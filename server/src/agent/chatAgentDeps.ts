import { freeMemory, limitsFromInfo } from './memorySize.js';
import { logError } from '../errors.js';
// Real wiring for the chat agent (chatAgent.ts stays pure and testable; this module holds the DB/provider imports).
// Locked chats only ever see normal data; an unlocked chat of an unlocked owner may also use their locked skills,
// hidden memory and hidden files — exactly like a hidden workflow's run.
import { redactTools } from './vaultTools.js';
import { helperTools } from './helperTools.js';
import { offTools } from './toolSwitch.js';
import { readdirSync } from 'node:fs';
import { LESSONS_ABOUT, LESSONS_FILE, LESSONS_NAME, lessonsBody, parseLessons } from './lessons3d.js';
import { addCaught, forgetFact, knownLines, memoryIndex, readableSpaces, readFact, saveFact } from '../services/chatMemory.js';
import { readArchived, searchArchive } from '../services/chatArchive.js';
import { messagesOfAnyChat } from '../services/hivebotChatStore.js';
import { indexMemory, memorySearchSettings, recallMemories, type Embedder } from '../services/memoryRecall.js';
import { randomUUID } from 'node:crypto';
import { chatFolderNote } from '../services/chatFolder.js';
import { extname } from 'node:path';
import type { AgentScore, Candidate, CardNow, CanvasGraph, Chat, ChatAttachment, PickCase, PickLevel, WorkBest, WorkKind } from '@hivemind/shared';
import { AGENT_MIN, agentScores, CHAT_FILE_TEXT_MAX, equalTo, GOOD_ENOUGH, isOut, mayPick, pickPair, pickRole, rowsFor, seat, seesPictures, speedFacts, toolsFact, withAgentJobs, WORK_MAX_MS, WORKS as WORK_INFO } from '@hivemind/shared';
import { countForced, requiredToolStream, schemaToolStream } from './forceCall.js';
import { EVAL_USER } from './evalUser.js';
import { isCloudName, isTestUser } from '../services/testUserId.js';
import { rawToolStream, useRawTools } from './rawTools.js';
import { fileForModel } from '../services/chatFiles.js';
import { db, getSetting, setSetting } from '../db/index.js';
import { builderSystemPrompt, builderUserPrompt, parseReply, pictureLookers, toGraph } from '../builder/index.js';
import { validateGraph } from '../engine/graph.js';
import { buildCatalog, type CatalogEntry } from './modelCatalog.js';
import { designerModel, goneModels, idOf, modelFacts, namedModels, onlyAsked, planModels, workflowModels, WORKS, type Work } from './workflowModels.js';
import type { ChatMessage, ChatRequest, StreamChunk } from '../providers/types.js';
import type { User } from '../api/auth.js';
import { allowedFor } from '../services/access.js';
import { allowedModelsOf, colibriGpuHost, GPU_MARGIN, gpuFreerFor, resolverFor, usableRows } from '../api/providers.js';
import { holdHost, holdHostShared, hostBusy, hostHolder, hostHolding, hostWaitingFor } from '../engine/run.js';
import { currentGpuClass, gpuPriority, makeRoom, ollamaCard } from '../services/gpuPriority.js';
import { isDeskModel } from '../providers/ollama.js';
import { splitModelId } from '../services/v1Models.js';
import type { WaitCard } from '../services/cardWait.js';
import { callsInFlight } from '../services/gpuWatcher.js';
import { gpuLabel, modelKey, routerStatus } from '../services/routerStatus.js';
import { gpuCards, gpuGoneWhy, noteGpuGone, smiText, turnNotice, type GpuTurnNotice } from '../services/gpuHealth.js';
import type { ModelPlace } from '@hivemind/shared';
import { currentUse, gpuPinFor, pinGpu, testLanes } from '../services/modelUse.js';
import type { ResolvedProvider } from '../engine/run.js';
import { skillsForRun } from '../services/skills.js';
import { skillsNamed } from './skillNames.js';
import { read as readMemory, tree as memoryTree } from '../services/memoryFiles.js';
import { getProject, isTextPath, listProjects, projectTree, readProjectText, recordChanges, writeProjectFile } from '../services/projects.js';
import { NO_TOOLS } from './noTools.js';
import { isPictureFile } from './pictureRecipe.js';
import { mayUseFile, ownPath, readOwnFile, safePath, writeUnique } from '../services/files.js';
import { checkPictureBatch, pictureCheckInstalled, runWorker, type GpuTurn, type PictureCheckDeps } from '../services/pictureCheck.js';
import { downloadImages, searchImages } from '../services/imageSearch.js';
import { isUnlocked } from '../services/unlock.js';
import type { AgentTool, ChatAgentDeps, CheckerTurn, Picture, TurnContext, WorkflowDesign } from './chatAgent.js';
import { getChatModelSettings, isOpenModel } from './chatModelSettings.js';
import { avoided, chooseRated, failedOn, tallies } from './modelSheets.js';
import { onlineInfo, typeTagsOf } from '../services/modelTypeTags.js';
import { benchCards, byModel, getBench, type BenchResult } from './modelBench.js';
import { hardPct, trusted, trustedScore } from './benchScore.js';
import { agentBestOn, getAgentRuns } from './agentScores.js';
import { baseUrlOf, comfyQueue, comfyQueueWhy, freeComfy, listImageModels, loraEntries, loraInfo, makeImages } from './chatImages.js';
import { sameModel } from '../events/runs.js';
import { findAndDownloadLora, usableLoraName, type DownloadedLora } from './loraDownload.js';
import { candidateFromLink, findLoras } from './loraFind.js';
import { familyOf, forLock } from './picturePlan.js';
import { loraCardFor, loraLocked } from './loraCardStore.js';
import { matchLoras } from './picturePlan.js';
import { token as hfToken } from '../lab/hf.js';
import { civitaiKey } from '../api/chatSettings.js';
import { chatTools, projectInScope, projectNowOf } from './chatTools.js';
import { skillCallAfterYes } from './skillRun.js';
import { mesh3dDep } from './mesh3dWire.js';
import { candidatesOf, choose, noteReal, realScores, type WorkChoice, type WorkPick } from './bestModel.js';
import { anyShapeReady, draftShape } from '../services/anyShape.js';
import { draftTurn } from '../services/anyShapeGpu.js';
import { fileProgressStore } from '../services/chatProgress.js';

const userById = (id: string): User | undefined => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined;
/**
 * R139: a fetched LoRA counts as installed only when ComfyUI lists it and this chat may use it ("Installed" was said of
 * one a normal chat never sees, 2026-12-21). The message never names a hidden file.
 */
async function usable(ownerId: string, unlocked: boolean, got: DownloadedLora | undefined): Promise<DownloadedLora | undefined> {
  if (!got) return undefined;
  const listed = await listImageModels(need(ownerId), getChatModelSettings(ownerId).images.providerId).catch(() => undefined);
  if (!listed) return got;
  const name = usableLoraName(got.name, listed.loras, (n) => unlocked || !loraLocked(ownerId, n));
  if (!name) throw new Error(`A LoRA was found (${got.page}) but it is not ready for this chat: it is still downloading, or it is not among the LoRAs normal chats may use (the user can change that on the Models page). Go on without it and say so.`);
  return { ...got, name };
}

/**
 * R150: what ComfyUI lists now (read fresh) and what this chat may use: a downloaded LoRA is only returned once ComfyUI
 * lists it, and "already exists" in a folder this chat may not use goes on to the next candidate.
 */
const lockAware = (ownerId: string, unlocked: boolean) => ({
  listLoras: async () => (await listImageModels(need(ownerId), getChatModelSettings(ownerId).images.providerId)).loras,
  mayUse: (n: string) => unlocked || !loraLocked(ownerId, n),
});
/** R150: the base family of the picture model in use (illustrious when it says nothing). */
const pictureFamily = (ownerId: string) => {
  const f = familyOf(getChatModelSettings(ownerId).images.preferred);
  return f === 'other' ? 'illustrious' : f;
};

const need = (id: string): User => {
  const u = userById(id);
  if (!u) throw new Error(`Unknown owner "${id}"`);
  return u;
};
/** An unlocked chat sees the hidden part only while its owner is unlocked too. */
const hiddenOk = (user: User, chat: Chat) => chat.lock === 'unlocked' && isUnlocked(user as Parameters<typeof isUnlocked>[0]);

/** R294: the chat's tools and its helpers, who get the looking tools of the same list (not what the user switched off). */
function withHelpers(o: { ownerId: string; chat: Pick<Chat, 'id'>; model: string; pinned?: boolean }, tools: AgentTool[]): AgentTool[] {
  const off = offTools(o.ownerId);
  return [...tools, ...helperTools({ chatId: o.chat.id, model: o.model, ...(!o.pinned && { best: async () => (await roleModel(o.ownerId, 'agent', 'normal', o.model))?.id }), tools: tools.filter((t) => !off.has(t.def.function.name)), stream: (req, signal) => streamModel(o.ownerId, req.model, req, signal) })];
}

/** Stream one "providerId/model" through the real provider adapter (same path /v1 uses). */
export async function* streamModel(ownerId: string, modelId: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
  const split = splitModelId(modelId);
  if (!split) throw new Error(`No model set (got "${modelId || '(empty)'}") — pick one in Settings → Chat.`);
  if (isTestUser(ownerId) && isCloudName(split.model)) throw new Error(`The test uses local models only, not ${modelId}`);
  const user = need(ownerId);
  const provider = await resolverFor(user)(split.providerId);
  // R167: an Ollama model types its tool calls as text (shown live) unless that is off in Settings → Chat.
  const raw = provider.kind === 'ollama' && !!req.rawTools && getChatModelSettings(ownerId).liveToolCalls !== false;
  const run = (r: ChatRequest, sig: AbortSignal) => {
    const adapter = (x: ChatRequest, g: AbortSignal) => provider.adapter.stream(x, g);
    // A chat step that must bring a tool call: tool_choice where the engine knows it, a schema on Ollama (it ignores that).
    if (r.rawTools && r.tools?.length && r.toolChoice === 'required') {
      if (raw) useRawTools(r); // native tools from here on
      return (provider.kind === 'ollama' ? schemaToolStream : requiredToolStream)(adapter, r, sig, (...what) => countForced(ownerId === EVAL_USER ? `agent test: ${modelId}` : modelId, ...what));
    }
    return raw && useRawTools(r) ? rawToolStream(adapter, r, sig) : adapter(r, sig);
  };
  // CPU-only servers, cloud models and servers that run side by side need no turn on the GPU.
  // A CPU-only call (the picture checker) runs next to ComfyUI: it never waits for or takes the GPU.
  // gpuHeld: the picture checker's own turn on the GPU (checkerTurn holds it, or it fits next to ComfyUI).
  if (!provider.local || req.cpu || req.gpuHeld || (provider.exclusive === false && !provider.sharesGpu)) {
    yield* run({ ...req, model: split.model }, signal);
    return;
  }
  // A "parallel" Ollama on this GPU: side by side with its own models, but it waits for the picture check / ComfyUI /
  // training (2026-12-11: test_site's vision model loaded a 27B in the middle of the picture check → out of memory).
  if (provider.exclusive === false) {
    const busy = hostBusy(provider.hostKey) ? (hostHolder(provider.hostKey) ?? 'another job') : undefined;
    if (busy) yield { type: 'note', text: `Waiting for the GPU — ${busy} is using it…` };
    const release = await holdHostShared(provider.hostKey, { signal });
    try {
      yield* run({ ...req, model: split.model }, signal);
    } finally {
      release();
    }
    return;
  }
  // R307: the Model test on its own card: beside its other cards, never next to an exclusive job (ComfyUI, training). A
  // chat during such a test takes the card the test just freed for it; the test on the other card goes on.
  const test = !!currentUse()?.startsWith('Model test');
  const pin = test ? gpuPinFor(split.model) : undefined;
  const mine = pin ?? (testLanes.on && !test && !hostBusy(provider.hostKey) ? (await freedLane(user, provider, split.model, signal))?.uuid : undefined);
  if (mine) {
    const held: (() => void)[] = [];
    try {
      held.push(await holdHostShared(provider.hostKey, { signal }));
      held.push(await holdHost(`${provider.hostKey}#${mine}`, { signal, label: pin ? 'Model test' : 'Chat', model: `chat:${modelId}`, priority: gpuPriority({ cls: currentGpuClass() ?? 'watched' }) }));
      const bytes = (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes;
      if (mine !== 'cpu') await gpuFreerFor(user)(provider.hostKey, split.providerId, { model: split.model, beside: true, ...(bytes && { bytes }) }).catch(() => {});
      yield* run({ ...req, model: split.model, route: mine }, signal);
    } finally {
      held.reverse().forEach((release) => release());
    }
    return;
  }
  // R111: one lane per GPU. The machine's GPU turn is taken (ComfyUI drawing, the picture check, another chat), but
  // this Ollama has more GPUs (ollama-gpu-router): run now on a GPU that is free and holds the whole model, pinned
  // there, instead of waiting (2026-12-18: a chat waited ~50 min for the 3080 while the T4 sat empty).
  if (hostBusy(provider.hostKey)) {
    const lane = await freeLane(user, provider, split.model);
    if (lane) {
      const key = `${provider.hostKey}#${lane.uuid}`;
      const releaseLane = await holdHost(key, { signal, label: 'Chat', model: `chat:${modelId}`, priority: gpuPriority({ cls: currentGpuClass() ?? 'watched' }) });
      try {
        yield { type: 'note', text: `${hostHolder(provider.hostKey) ?? 'Another job'} is using the main GPU — running on the ${lane.name} instead` };
        yield* run({ ...req, model: split.model, route: lane.uuid }, signal);
      } finally {
        releaseLane();
      }
      return;
    }
  }
  // A GPU model takes its turn on that machine's GPU like a workflow does: it waits while ComfyUI (pictures),
  // training or another model works, and frees the GPU (other servers unload) before it loads — and a picture job
  // later frees it again, so the two never fight over the memory.
  const busy = hostBusy(provider.hostKey) ? (hostHolder(provider.hostKey) ?? 'another job') : undefined;
  if (busy) yield { type: 'note', text: `Waiting for the GPU — ${busy} is using it…` };
  // R188: a conversation goes first (then a chat someone watches, then background work), and idle models make room for it.
  const release = await holdHost(provider.hostKey, { signal, label: 'Chat', model: `chat:${modelId}`, priority: gpuPriority({ cls: currentGpuClass() ?? 'watched' }) });
  try {
    const bytes = (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes;
    const card = ollamaCard(provider, (m) => isDeskModel(m.split('/').pop()!));
    if (card) for (const text of await makeRoom(card, { model: split.model, ...(bytes && { bytes }) }, currentGpuClass() ?? 'watched').catch(() => [])) yield { type: 'note', text };
    await gpuFreerFor(user)(provider.hostKey, split.providerId, { model: split.model, ...(bytes && { bytes }) }).catch(() => {});
    yield* run({ ...req, model: split.model }, signal);
  } finally {
    release();
  }
}

/** R349: what each card does now, for a chat that waits for this model; [] = no cards known (one plain Ollama, the cloud). */
export async function waitCards(ownerId: string, modelId: string): Promise<WaitCard[]> {
  const split = splitModelId(modelId);
  if (!split) return [];
  const user = need(ownerId);
  const provider = await resolverFor(user)(split.providerId);
  if (!provider.local || !provider.baseUrl) return [];
  const base = provider.baseUrl;
  const images = getChatModelSettings(ownerId).images.providerId;
  const [rs, comfyName, line] = await Promise.all([routerStatus(base, 2000).catch(() => null), comfyGpuName(user), images ? comfyQueue(images).catch(() => undefined) : undefined]);
  return (rs?.routes ?? []).filter((r) => !r.cpu).map((r): WaitCard => {
    const name = gpuLabel(r.name);
    const mine = r.models.some((m) => modelKey(m.model) === modelKey(split.model));
    const answering = r.models.map((m) => m.model).filter((m) => modelKey(m) !== modelKey(split.model) && (callsInFlight(base, m) > 0 || (r.calls ?? 0) > 1));
    return { name, ...(line && comfyName?.includes(name) && { comfy: line }), ...(answering.length && { answering }), ...(mine && { ours: { before: answering.length ? 0 : Math.max(0, (r.calls ?? 1) - 1) } }) };
  });
}

/** R272: what holds the GPU, in words: pictures only when ComfyUI has the turn, else the model or job that has it. */
export function gpuHeldWhy(holder?: { label?: string; model?: string }): string {
  const model = holder?.model ?? '';
  if (model === 'comfyui') return holder?.label === 'Chat 3D model' ? 'ComfyUI makes a 3D model' : 'ComfyUI makes pictures';
  const [, who, id] = /^(chat|checker):(.+)$/.exec(model) ?? [];
  if (id) return `${who === 'chat' ? 'another chat' : 'the picture check'} uses ${splitModelId(id)?.model ?? id}`;
  return `${holder?.label ?? 'another job'} is using it`;
}

/** A GPU model whose GPU something else holds right now (ComfyUI drawing, training, another model): the director steps in. Says what holds it. */
async function gpuBusy(ownerId: string, modelId: string): Promise<string | false> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  if (!provider.local || provider.exclusive === false) return false;
  // R111: another GPU of the same Ollama is free for it → not busy, it runs there.
  if (!hostBusy(provider.hostKey)) return false;
  const why = gpuHeldWhy(hostHolding(provider.hostKey));
  return (await freeLane(need(ownerId), provider, split.model)) ? false : why;
}

/**
 * R118: a GPU for the picture check NEXT TO the job holding the machine's GPU turn: not ComfyUI's GPU, room for the
 * check, nothing of ours answering there. Only while the machine's turn is taken (else the normal turn frees a GPU).
 */
async function checkLane(user: User, key: string): Promise<{ uuid: string; name: string } | undefined> {
  if (!hostBusy(key)) return undefined;
  const ollama = (await Promise.all(usableRows(user, allowedFor(user)).filter((r) => r.enabled && r.local && !r.cpu_only).map((r) => resolverFor(user)(r.id).catch(() => undefined)))).find((p) => p?.hostKey === key && p.baseUrl);
  if (!ollama?.baseUrl) return undefined;
  const rs = await routerStatus(ollama.baseUrl, 2000).catch(() => null);
  const comfyName = await comfyGpuName(user);
  for (const r of rs?.routes ?? []) {
    if (r.cpu || !r.uuid) continue;
    const name = gpuLabel(r.name);
    if (comfyName?.includes(name) || r.busy || hostBusy(`${key}#${r.uuid}`)) continue;
    if ((r.freeBytes ?? 0) < PICTURE_CHECK_VRAM + GPU_MARGIN) continue;
    return { uuid: r.uuid, name };
  }
  return undefined;
}

/** R115: the GPU for the picture checker: ComfyUI's (just freed for it) when it has room, else the GPU with the most room. */
async function checkerRoute(user: User, provider: ResolvedProvider, bytes?: number): Promise<{ uuid: string; name: string } | undefined> {
  if (!provider.baseUrl) return undefined;
  const rs = await routerStatus(provider.baseUrl, 0).catch(() => null);
  const gpus = (rs?.routes ?? []).filter((r) => !r.cpu && r.uuid);
  if (!gpus.length) return undefined;
  const need = (bytes ?? 0) * 1.2;
  const comfy = await comfyGpuName(user);
  const fits = gpus.filter((r) => (r.freeBytes ?? 0) >= need);
  const pick = fits.find((r) => comfy?.includes(gpuLabel(r.name))) ?? [...(fits.length ? fits : gpus)].sort((a, b) => (b.freeBytes ?? 0) - (a.freeBytes ?? 0))[0];
  return { uuid: pick.uuid!, name: gpuLabel(pick.name) };
}

/** R111: ComfyUI's GPU name ("cuda:0 NVIDIA GeForce RTX 3080 : cudaMallocAsync"), looked up once per 10 minutes. */
const comfyGpu = new Map<string, { at: number; name?: string }>();
async function comfyGpuName(user: User): Promise<string | undefined> {
  const id = getChatModelSettings(user.id).images.providerId;
  if (!id) return undefined;
  const c = comfyGpu.get(id);
  if (c && Date.now() - c.at < 600_000) return c.name;
  const p = await resolverFor(user)(id).catch(() => undefined);
  const name = (await p?.adapter.health?.().catch(() => undefined))?.gpu?.name;
  comfyGpu.set(id, { at: Date.now(), name });
  return name;
}

/**
 * R111: a GPU of this Ollama (behind ollama-gpu-router) where the model can run right now next to the job holding
 * the machine's GPU turn: not ComfyUI's GPU (a picture may grow into its memory any moment), not answering, no other
 * HiveMind chat on it, and room for the whole model plus its context. In the router's order (fastest first).
 */
export async function freeLane(user: User, provider: ResolvedProvider, model: string, o: { /** ComfyUI is not drawing: its card counts too. */ comfyToo?: boolean; maxAgeMs?: number } = {}): Promise<{ uuid: string; name: string } | undefined> {
  if (!provider.baseUrl) return undefined;
  const rs = await routerStatus(provider.baseUrl, o.maxAgeMs ?? 2000).catch(() => null);
  const gpus = rs?.routes.filter((r) => !r.cpu && r.uuid) ?? [];
  if (gpus.length < 2) return undefined;
  const size = (await provider.modelInfo(model).catch(() => undefined))?.sizeBytes;
  if (!size) return undefined;
  const comfy = o.comfyToo ? undefined : await comfyGpuName(user);
  for (const r of gpus) {
    const name = gpuLabel(r.name);
    if (comfy && comfy.includes(name)) continue;
    if (r.busy || hostBusy(`${provider.hostKey}#${r.uuid}`)) continue;
    if ((r.freeBytes ?? 0) < size * 1.25 + 1024 ** 3) continue;
    return { uuid: r.uuid!, name };
  }
  return undefined;
}

/** R307: the card the Model test frees for a chat: its answer is being cut off right now, so look a few times. */
async function freedLane(user: User, provider: ResolvedProvider, model: string, signal: AbortSignal) {
  for (let i = 0; i < 6 && !signal.aborted; i++) {
    if (i) await new Promise((r) => setTimeout(r, 500));
    const lane = await freeLane(user, provider, model, { comfyToo: true, maxAgeMs: 0 });
    if (lane) return lane;
  }
  return undefined;
}

/** A model on a local server that shares its GPU (not CPU-only, not side by side): ComfyUI can unload it. */
async function isGpuModel(ownerId: string, modelId: string): Promise<boolean> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  return !!provider.local && provider.exclusive !== false && !/(^|\/)hivemind-desk-/i.test(split.model);
}

/**
 * R152: one line for the start of a turn when a graphics card dropped out — nvidia-smi reports a card error, or this GPU
 * model is loaded fully on the processor although a GPU has room. A desk model / CPU-only server (on the CPU on purpose)
 * never gives one. nvidia-smi at most once a minute; logged once per event.
 */
async function gpuTrouble(ownerId: string, modelId: string): Promise<GpuTurnNotice | undefined> {
  const split = splitModelId(modelId);
  if (!split) return undefined;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  if (!provider.local || provider.exclusive === false || isDesk(split.model)) return undefined;
  const { smiOutput } = await import('../engines/localEngine.js');
  const log = (message: string, detail?: string) => logError({ source: 'provider', message, ...(detail && { detail }) });
  // R154: the cards (named, with since when); the same cached nvidia-smi read.
  const cards = await gpuCards(smiOutput, log).catch(() => []);
  const smi = await smiText(smiOutput);
  const loaded = (await provider.adapter.loaded?.().catch(() => []))?.find((m) => sameModel(m.model, split.model));
  const router = provider.baseUrl ? await routerStatus(provider.baseUrl, 60_000).catch(() => null) : null;
  const why = gpuGoneWhy({ smi, gpuModel: true, ...(loaded && { loaded }), hostBusy: hostBusy(provider.hostKey), router });
  noteGpuGone(why, log);
  return turnNotice(cards, why);
}

/**
 * R154: where a model runs right now, for the running status of a turn. 'cpu' only for a model that belongs on a GPU
 * (a local GPU server, not the desk model, not a CPU-only server or a model the owner put on the processor): those are
 * on the processor on purpose and never get the "slow" label. Cheap: Ollama's /api/ps and the router's cached status.
 */
export async function modelPlace(ownerId: string, modelId: string): Promise<ModelPlace> {
  const split = splitModelId(modelId);
  if (!split) return { where: 'unknown' };
  const provider = await resolverFor(need(ownerId))(split.providerId).catch(() => undefined);
  if (!provider?.local || provider.exclusive === false || isDesk(split.model)) return { where: 'unknown' };
  const loaded = (await provider.adapter.loaded?.().catch(() => []))?.find((m) => sameModel(m.model, split.model));
  if (!loaded) return { where: 'unknown' };
  if (loaded.gpu) return /^cpu$/i.test(loaded.gpu) ? { where: 'cpu' } : { where: 'gpu', gpu: gpuLabel(loaded.gpu) };
  if (loaded.sizeBytes > 0 && loaded.vramBytes === 0) return { where: 'cpu' };
  if (!(loaded.vramBytes > 0)) return { where: 'unknown' };
  // Without the router: the card's name when this server has exactly one working card.
  const { smiOutput } = await import('../engines/localEngine.js');
  const up = (await gpuCards(smiOutput).catch(() => [])).filter((c) => c.state !== 'gone' && c.id !== 'fault');
  return up.length === 1 ? { where: 'gpu', gpu: up[0].name } : { where: 'gpu' };
}

/** Take a GPU model off the GPU right away (a CPU or cloud model: nothing to do). R151: also after a Model test pause. */
export async function freeGpu(ownerId: string, modelId: string): Promise<boolean> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  if (!provider.local || provider.exclusive === false || !provider.adapter.unload) return false;
  await provider.adapter.unload(split.model);
  return true;
}

/**
 * Waits (at most maxMs) until the GPU has `bytes` free, as the server reports it (ComfyUI /system_stats). The free
 * amount at the end; undefined when the server cannot tell.
 */
export async function waitVramFree(adapter: { vramFree?(): Promise<number | undefined> }, bytes: number, o: { signal?: AbortSignal; maxMs?: number; stepMs?: number } = {}): Promise<number | undefined> {
  if (!adapter.vramFree) return undefined;
  const until = Date.now() + (o.maxMs ?? 20_000);
  for (;;) {
    const free = await adapter.vramFree().catch(() => undefined);
    if (free === undefined || free >= bytes || Date.now() >= until || o.signal?.aborted) return free;
    await new Promise((r) => setTimeout(r, o.stepMs ?? 500));
  }
}

/** GPU memory the local Picture check needs for its batch (CLIP, tagger, captioner). */
export const PICTURE_CHECK_VRAM = 7000 * 1024 ** 2;

/** Seconds for a timed status line ("1.4s"). */
const secsOf = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/** The picture checker's context size: every call and the load use the same, or Ollama loads it twice. */
export const CHECKER_CTX = 8192;
const isDesk = (model: string) => /(^|\/)hivemind-desk-/i.test(model);

/**
 * Where the picture checker runs: 'none' — it needs no turn on ComfyUI's GPU (cloud, a CPU server, the desk model, or
 * another GPU); 'beside' — it fits in the GPU memory ComfyUI leaves free with its checkpoint loaded (it checks while
 * the next picture renders); 'swap' — it does not fit: the two take turns.
 */
async function checkerRoom(ownerId: string, modelId: string): Promise<'none' | 'beside' | 'swap'> {
  const split = splitModelId(modelId);
  if (!split) return 'none';
  const user = need(ownerId);
  const resolve = resolverFor(user);
  const provider = await resolve(split.providerId);
  if (!provider.local || (provider.exclusive === false && !provider.sharesGpu) || isDesk(split.model)) return 'none';
  const comfyId = getChatModelSettings(ownerId).images.providerId;
  const comfy = comfyId ? await resolve(comfyId).catch(() => undefined) : undefined;
  if (!comfy || comfy.hostKey !== provider.hostKey) return 'none';
  const bytes = (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes;
  const free = await comfy.adapter.vramFree?.().catch(() => undefined);
  // Room for the weights, their context and what ComfyUI needs while it samples.
  return bytes && free !== undefined && free >= bytes * 1.15 + 2 * GPU_MARGIN ? 'beside' : 'swap';
}

/**
 * The local Picture check's turn on the GPU it shares with ComfyUI: the same GPU lock as ComfyUI jobs (waiting at most
 * waitMs), then ComfyUI jobs that are not ours are waited for (never interrupted), ComfyUI frees its memory and the
 * models on that GPU's servers are unloaded. release() gives the lock back (the worker process has ended by then).
 */
async function pictureGpuTurn(user: User, o: { signal: AbortSignal; waitMs: number; note: (t: string) => void }): Promise<GpuTurn> {
  const comfyId = getChatModelSettings(user.id).images.providerId;
  const comfy = comfyId ? await resolverFor(user)(comfyId).catch(() => undefined) : undefined;
  const key = comfy?.hostKey ?? 'hivemind-gpu';
  // R118: another GPU of this machine has room (the T4 while ComfyUI draws on the 3080): check there right away, side by
  // side with ComfyUI — no waiting for its picture, no freeing its memory.
  const lane = await checkLane(user, key);
  if (lane) {
    const give = await holdHost(`${key}#${lane.uuid}`, { signal: o.signal, label: 'Picture check', model: 'picture-check' });
    o.note(`Checking on the ${lane.name} while ComfyUI keeps its GPU`);
    return { kind: 'gpu', gpu: lane.uuid, release: async () => give() };
  }
  const until = Date.now() + o.waitMs;
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  o.signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, o.waitMs);
  const holder = hostBusy(key) ? (hostHolder(key) ?? 'another job') : undefined;
  if (holder) o.note(`Waiting for the GPU — ${holder} is using it…`);
  let give: () => void;
  try {
    give = await holdHost(key, { signal: ctl.signal, label: 'Picture check', model: 'picture-check' });
  } catch {
    if (o.signal.aborted) throw new Error('Stopped');
    return { kind: 'busy', holder: holder ?? 'another job' };
  } finally {
    clearTimeout(timer);
    o.signal.removeEventListener('abort', stop);
  }
  try {
    if (comfy && comfyId) {
      let told = false;
      for (;;) {
        const jobs = await comfyQueue(comfyId);
        if (!jobs) break;
        if (o.signal.aborted) throw new Error('Stopped');
        if (Date.now() > until) {
          give();
          return { kind: 'busy', holder: `ComfyUI is running ${jobs} job${jobs > 1 ? 's' : ''} that ${jobs > 1 ? 'are' : 'is'} not ours` };
        }
        if (!told) o.note(`ComfyUI is running ${jobs} job${jobs > 1 ? 's' : ''} that ${jobs > 1 ? 'are' : 'is'} not ours — waiting, never interrupting…`);
        told = true;
        await new Promise((r) => setTimeout(r, 3000));
      }
      const f0 = Date.now();
      const need = PICTURE_CHECK_VRAM;
      await freeComfy(comfyId);
      // R40: ComfyUI lets go first; the chat models are unloaded only when that is not enough room. Unloading them on
      // every check made the next step reload the chat model (65 s for the 4B at the end of "make it six").
      // ComfyUI's /free only sets a flag and answers at once ("freed in 0.0s" while it still held its checkpoint):
      // wait until its free VRAM really rose.
      let free = await waitVramFree(comfy.adapter, need, { signal: o.signal, maxMs: 8000 });
      const keptChat = free !== undefined && free >= need;
      if (!keptChat) {
        await gpuFreerFor(user)(key, comfyId, { bytes: need }).catch(() => {});
        free = await waitVramFree(comfy.adapter, need, { signal: o.signal });
      }
      o.note(`⏱ freed the GPU for the Picture check (${keptChat ? 'ComfyUI unloaded; the chat model stays loaded — there is room' : 'ComfyUI and the chat models unloaded'}) in ${secsOf(Date.now() - f0)}${free !== undefined ? ` — ${Math.round(free / 1024 ** 2)} MB free` : ''}`);
    }
  } catch (e) {
    give();
    throw e;
  }
  return { kind: 'gpu', release: async () => give() };
}

/** The local Picture check for this owner: one worker process per batch, under the shared GPU lock. */
export function pictureCheckDepsFor(user: User): PictureCheckDeps {
  return {
    run: runWorker,
    gpuTurn: (o) => pictureGpuTurn(user, o),
    // The check runs on this machine's GPU: every GPU user of it lets go (Ollama models of every host key that is this
    // machine, the voice engine, ComfyUI's loaded models) — a 2nd try after "not enough free GPU memory".
    freeGpu: async (needMb) => {
      const comfyId = getChatModelSettings(user.id).images.providerId;
      const comfy = comfyId ? await resolverFor(user)(comfyId).catch(() => undefined) : undefined;
      if (comfyId) await freeComfy(comfyId).catch(() => {});
      const bytes = needMb * 1024 ** 2 * 4; // ask for more than needed: free everything, not just "enough"
      for (const key of new Set([comfy?.hostKey, colibriGpuHost()].filter((k): k is string => !!k))) await gpuFreerFor(user)(key, comfyId, { bytes }).catch(() => {});
      if (comfy) await waitVramFree(comfy.adapter, needMb * 1024 ** 2);
    },
  };
}

/** A batch of the owner's own files (paths as stored), checked locally. */
export function checkOwnPictures(user: User, batch: Parameters<typeof checkPictureBatch>[0], o: Parameters<typeof checkPictureBatch>[2]) {
  const abs = (ps: string[] | undefined) => (ps ?? []).map((p) => ownPath(user, p, { run: true }));
  return checkPictureBatch({ ...batch, pictures: abs(batch.pictures), refs: abs(batch.refs) }, pictureCheckDepsFor(user), o);
}

/** checkOwnPictures for an owner id (the workflow block "Check picture"). */
export const checkPicturesOf = (ownerId: string, batch: Parameters<typeof checkPictureBatch>[0], o: Parameters<typeof checkPictureBatch>[2]) => checkOwnPictures(need(ownerId), batch, o);

/**
 * The picture checker's turn on the GPU, taking turns with ComfyUI: wait for the GPU lock (at most waitMs), wait while
 * ComfyUI runs jobs that are not ours (never interrupt them), let ComfyUI free its memory, load the checker on the GPU
 * with a short keep_alive and make sure it really is on the GPU. release() unloads it (keep_alive 0) and frees the lock.
 */
async function checkerTurn(ownerId: string, modelId: string, o: { signal: AbortSignal; waitMs: number; note: (t: string) => void; live?: (t: string) => void; foreignMs?: number }): Promise<CheckerTurn> {
  const split = splitModelId(modelId);
  if (!split) return { kind: 'none' };
  const user = need(ownerId);
  const resolve = resolverFor(user);
  const provider = await resolve(split.providerId);
  if (!provider.local || provider.exclusive === false || isDesk(split.model)) return { kind: 'none' };
  const until = Date.now() + o.waitMs;
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  o.signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, o.waitMs);
  const holder = hostBusy(provider.hostKey) ? (hostHolder(provider.hostKey) ?? 'another job') : undefined;
  if (holder) o.note(`Waiting for the GPU — ${holder} is using it…`);
  // R87: a live line while it waits: who holds the GPU and for how long (never a silent wait).
  const asked = Date.now();
  const waited = () => `${Math.round((Date.now() - asked) / 1000)} s`;
  const tick = o.live ? setInterval(() => o.live!(`⏳ The picture check waits for the GPU — ${hostHolder(provider.hostKey) ?? holder ?? 'another job'} is using it (waited ${waited()})`), 5000) : undefined;
  let release: (() => void) | undefined;
  try {
    release = await holdHost(provider.hostKey, { signal: ctl.signal, label: 'Picture check', model: `checker:${modelId}` });
  } catch {
    if (o.signal.aborted) throw new Error('Stopped');
    return { kind: 'busy', holder: holder ?? 'another job' };
  } finally {
    clearTimeout(timer);
    clearInterval(tick);
    o.signal.removeEventListener('abort', stop);
  }
  const give = release;
  try {
    // ComfyUI jobs that are not ours (ours never run while we hold the lock): wait for them, never interrupt them.
    const comfyId = getChatModelSettings(ownerId).images.providerId;
    const comfy = comfyId ? await resolve(comfyId).catch(() => undefined) : undefined;
    const sameGpu = !!comfy && comfy.hostKey === provider.hostKey;
    if (sameGpu) {
      let told = false;
      const foreignSince = Date.now();
      for (;;) {
        const why = await comfyQueueWhy(comfyId);
        const jobs = why ? why.running + why.pending : 0;
        if (!why || !jobs) break;
        if (o.signal.aborted) throw new Error('Stopped');
        o.live?.(`⏳ The picture check waits: ${why.line} (waited ${waited()})`);
        // R87: a job that is not ours (a video from another app…): after about a minute the user decides (buttons).
        if (Date.now() > until || Date.now() - foreignSince > (o.foreignMs ?? o.waitMs)) {
          give();
          return { kind: 'busy', holder: why.foreign ? why.line.split(';')[0] : `ComfyUI is running ${jobs} job${jobs > 1 ? 's' : ''} that ${jobs > 1 ? 'are' : 'is'} not ours` };
        }
        if (!told) o.note(`ComfyUI is running ${jobs} job${jobs > 1 ? 's' : ''} that ${jobs > 1 ? 'are' : 'is'} not ours — waiting for ${jobs > 1 ? 'them' : 'it'}, never interrupting…`);
        told = true;
        await new Promise((r) => setTimeout(r, 3000));
      }
      const f0 = Date.now();
      await freeComfy(comfyId);
      o.note(`⏱ ComfyUI freed its VRAM in ${secsOf(Date.now() - f0)}`);
    }
    const l0 = Date.now();
    const bytes = (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes;
    await gpuFreerFor(user)(provider.hostKey, split.providerId, { model: split.model, ...(bytes && { bytes }) }).catch(() => {});
    // R115: pin it to the GPU just freed for it (ComfyUI's), else the GPU with the most room. The router only trusts a
    // GPU free for 15 s: a GPU freed a moment ago counted as "not stable" and the checker went to the CPU → "Stuck —
    // the checker would only fit on the CPU" while the 3080 was empty (2026-12-18).
    const route = await checkerRoute(user, provider, bytes);
    if (route) pinGpu(route.uuid, split.model);
    // Load it now with the checks' own context, and look where it went: a checker on the CPU is never used silently.
    if (provider.adapter.warm && provider.adapter.loaded) {
      await provider.adapter.warm(split.model, '2m', CHECKER_CTX);
      const me = (await provider.adapter.loaded().catch(() => [])).find((m) => sameModel(m.model, split.model));
      if (me && me.vramBytes === 0) {
        await provider.adapter.unload?.(split.model).catch(() => {});
        give();
        // R121: after ComfyUI and the chat models let go it still lands on the CPU: it is bigger than any free GPU — not
        // "GPU busy" (gemma4:26b, 20.6 GB, next to a 3080 with 9.4 GB and a T4 with 16 GB free, 2026-12-18).
        const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
        const rs = provider.baseUrl ? await routerStatus(provider.baseUrl, 0).catch(() => null) : null;
        const most = Math.max(0, ...(rs?.routes ?? []).filter((r) => !r.cpu).map((r) => r.freeBytes ?? 0));
        return { kind: 'toobig', why: `${split.model}${bytes ? ` needs ${gb(bytes)}` : ''}, more than any GPU has free${most ? ` (at most ${gb(most)})` : ''}` };
      }
    }
    o.note(`⏱ loaded the checker ${split.model} on the GPU in ${secsOf(Date.now() - l0)}`);
  } catch (e) {
    give();
    if (o.signal.aborted) throw e;
    return { kind: 'busy', holder: `the checker could not be loaded on the GPU (${(e as Error).message.slice(0, 160)})` };
  }
  return {
    kind: 'gpu',
    release: async () => {
      try {
        // More checks for this checker wait for the GPU: it stays loaded for them (they go next), no unload + reload.
        if (hostWaitingFor(provider.hostKey, `checker:${modelId}`)) {
          o.note(`Kept the checker loaded — more checks for it are queued`);
          return;
        }
        const u0 = Date.now();
        await provider.adapter.unload?.(split.model);
        o.note(`⏱ unloaded the checker in ${secsOf(Date.now() - u0)}`);
      } catch {
        /* it expires by itself (keep_alive 2m) */
      } finally {
        give();
      }
    },
  };
}

const CAP = 24_000;
const cut = (s: string, n = CAP) => (s.length > n ? `${s.slice(0, n)}\n…(cut off)` : s);

/** Skills as rules; projects, memory, files and workflows as reference text. */
async function context(ownerId: string, chat: Chat, attachments: ChatAttachment[], said = ''): Promise<TurnContext> {
  const user = need(ownerId);
  const hidden = hiddenOk(user, chat);
  const skills = skillsForRun(user, { hidden });
  const out: TurnContext = { skills: [], notes: [] };
  // R229: a skill named in the message itself counts for this turn, attached or not; it goes before the attached prompt skills.
  const named = said ? skillsNamed(said, skills.list().map((s) => s.name)) : [];
  const all: ChatAttachment[] = named.length
    ? [...named.map((name) => ({ kind: 'skill' as const, id: name, name })), ...attachments.filter((a) => a.kind !== 'skill' || (!named.includes(a.name) && !(/prompt/i.test(a.name) && named.some((n) => /prompt/i.test(n)))))]
    : attachments;
  for (const a of all) {
    try {
      if (a.kind === 'skill') {
        const text = skills.load(a.name);
        if (text) out.skills.push({ name: a.name, text });
        else out.notes.push({ kind: 'missing', name: a.name, text: skills.locked(a.name) ? 'This skill is locked: unlock the chat to use it.' : 'This skill no longer exists.' });
      } else if (a.kind === 'memory') {
        const isHidden = a.id.startsWith('hidden:');
        if (isHidden && !hidden) continue;
        const path = isHidden ? a.id.slice(7) : a.id;
        const space = isHidden ? 'hidden' : false;
        // A folder: every note in it, until the cap.
        const paths = path.endsWith('/') ? memoryTree(user.id, space).map((f) => f.path).filter((p) => p.startsWith(path)).slice(0, 40) : [path];
        const files = readMemory(user.id, paths, space).filter((f) => f.content);
        out.notes.push({ kind: 'memory', name: a.name, text: cut(files.map((f) => `# ${f.path}\n${f.content}`).join('\n\n')) });
      } else if (a.kind === 'project') {
        // R65: a locked chat never opens a hidden project (also not while unlock mode is on).
        const p = getProject({ ...user, space: chat.lock === 'unlocked' ? 'unlocked' : 'locked' }, a.id);
        const files = projectTree(p).filter((f) => !(f as { dir?: boolean }).dir);
        const readme = files.find((f) => /(^|\/)readme(\.md)?$/i.test(f.path) || /notes?\.md$/i.test(f.path));
        const body = readme ? readProjectText(p, readme.path) ?? '' : '';
        out.notes.push({ kind: 'project', name: a.name, text: cut(`Files:\n${files.slice(0, 200).map((f) => `- ${f.path}`).join('\n')}${body ? `\n\n${readme!.path}:\n${body}` : ''}`) });
      } else if (a.kind === 'file') {
        if (/\.(png|jpe?g|webp|gif)$/i.test(a.id)) continue;
        // R59: a file sent from the PC with this message (the chat's own files) gets more room than one that stays
        // attached every turn; both say where they are saved and say so when cut or not plain text.
        const fromPc = a.id.startsWith(`chats/${chat.id}/files/`);
        const data = readOwnFile(user, a.id, { run: hidden || fromPc });
        out.notes.push({ kind: 'file', name: a.name, text: await fileForModel(a.name, a.id, data, fromPc ? CHAT_FILE_TEXT_MAX : CAP) });
      } else if (a.kind === 'workflow') {
        out.notes.push({ kind: 'workflow', name: a.name, text: `The user's workflow "${a.name}" (id ${a.id}).` });
      }
    } catch (e) {
      out.notes.push({ kind: 'missing', name: a.name, text: `Could not read it: ${(e as Error).message}` });
    }
  }
  // R60: the chat's own folder (pictures, files added from the PC): the agent knows what is there and can move it.
  try {
    const note = chatFolderNote(chat.id);
    if (note) out.notes.push({ kind: 'chat-files', name: 'Chat files', text: note });
  } catch {
    /* no folder */
  }
  return out;
}

function pictures(ownerId: string, paths: string[]): Picture[] {
  const user = need(ownerId);
  const out: Picture[] = [];
  for (const p of paths) {
    try {
      out.push({ data: readOwnFile(user, p, { run: true }), ext: extname(p).slice(1).toLowerCase().replace('jpeg', 'jpg') || 'png' });
    } catch {
      /* gone */
    }
  }
  return out;
}

async function info(ownerId: string, modelId: string) {
  const split = splitModelId(modelId);
  if (!split) return undefined;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  const mi = await provider.modelInfo(split.model).catch(() => undefined);
  return { provider, mi, model: split.model };
}

/** Why a model counts as not available (for Problems): the provider's error, or "not in its list". */
async function whyUnavailable(ownerId: string, modelId: string): Promise<string> {
  try {
    const split = splitModelId(modelId);
    if (!split) return 'not a "provider/model" name';
    const provider = await resolverFor(need(ownerId))(split.providerId);
    const list = await provider.adapter.listModels();
    return list.some((m) => m.model === split.model || m.model === `${split.model}:latest`) ? 'it is there now (it was missing for a moment)' : `${split.providerId} has ${list.length} models, not this one`;
  } catch (e) {
    return (e as Error).message.slice(0, 300);
  }
}

async function available(ownerId: string, modelId: string): Promise<boolean> {
  const i = await info(ownerId, modelId).catch(() => undefined);
  if (!i) return false;
  if (i.mi) return true;
  // A provider that can't describe one model: look in its list.
  const list = await i.provider.adapter.listModels().catch(() => []);
  return list.some((m) => m.model === i.model || m.model === `${i.model}:latest`);
}

async function canSee(ownerId: string, modelId: string): Promise<boolean> {
  const i = await info(ownerId, modelId).catch(() => undefined);
  return !!i && seesPictures(i.model, i.mi);
}

/** The models this user may use (Settings → Access), for the Builder to choose from. */
async function allModels(user: User) {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.enabled);
  const lists = await Promise.allSettled(rows.map((r) => allowedModelsOf(r, access)));
  return lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []));
}

const cardSeen = new Map<string, number>();
/** R298: the models of this user with their test scores, and the memory of the fast graphics card. */
async function modelsForWorkflows(user: User): Promise<{ all: CatalogEntry[]; cardGB?: number }> {
  const all = await buildCatalog(user).catch(() => []);
  const url = usableRows(user, allowedFor(user)).find((r) => r.enabled && r.local && !r.cpu_only && all.some((e) => e.where === 'gpu' && e.id.startsWith(`${r.id}/`)))?.base_url;
  const free = url ? firstGpuRoom((await routerStatus(url, 5000).catch(() => null))?.routes ?? []) : undefined;
  // The most that was ever free: a picture being made right now does not make the card smaller for a workflow of later.
  if (url && free !== undefined) cardSeen.set(url, Math.max(free, cardSeen.get(url) ?? 0));
  const card = url ? cardSeen.get(url) : undefined;
  return { all, ...(card && { cardGB: card / 1e9 }) };
}

/** R298: what a saved workflow needs that is not there any more (its models), in words. */
async function workflowTrouble(ownerId: string, graph: CanvasGraph, lock: 'locked' | 'unlocked'): Promise<string[]> {
  const { all, cardGB } = await modelsForWorkflows(need(ownerId));
  return goneModels(graph, all, { lock, cardGB });
}

async function designWorkflow(o: Parameters<NonNullable<ChatAgentDeps['designWorkflow']>>[0]): Promise<WorkflowDesign> {
  const user = need(o.ownerId);
  const lock = o.lock ?? 'locked';
  const [models, { all, cardGB }] = await Promise.all([allModels(user), modelsForWorkflows(user)]);
  const rules = { lock, cardGB };
  const named = namedModels(o.repairOf ?? o.message, all);
  const may = new Set([...workflowModels(all, rules).map((e) => e.id), ...named, ...(o.current?.nodes.flatMap((n) => (n.config?.model ? [idOf(n.config.model)] : [])) ?? [])]);
  // Only the models it may use (picture and decision models have their own list); no catalog = all of them, as before.
  const offered = all.length ? models.filter((m) => m.kind || may.has(idOf(m))) : models;
  const facts = new Map(all.map((e) => [e.id, modelFacts(e)]));
  const saved = !!o.current && !o.repairOf;
  const extra = [
    `Give every block with a model "work": ${WORKS.map((w) => `"${w}"`).join(' | ')} (what it mostly does).`,
    ...(saved ? ['This changes a saved canvas. Change only what is asked and repeat everything else exactly. Next to "reply" and "canvas" also give "changed": [ids of the blocks you added, changed or removed] and "newModels": true only when the user asks for other models.'] : []),
  ];
  const messages: ChatMessage[] = [
    { role: 'system', content: `${builderSystemPrompt(offered, facts)}\n\n${extra.join('\n')}` },
    { role: 'user', content: builderUserPrompt(o.message, o.current) },
  ];
  const designer = designerModel(all, o.modelId, rules);
  const ask = async (modelId: string) => {
    let text = '';
    for await (const c of streamModel(o.ownerId, modelId, { model: modelId, messages, json: true, temperature: 0.2, think: false, maxTokens: 8192 }, o.signal)) if (c.type === 'token') text += c.text;
    return parseReply(text);
  };
  // The better planner may not load right now: then the chat's own model does it.
  const parsed = await ask(designer).catch((e) => {
    if (designer === o.modelId || o.signal.aborted) throw e;
    return ask(o.modelId);
  });
  const id = `chat-wf-${randomUUID().slice(0, 8)}`;
  if (!parsed.canvas) return { id, name: 'Chat workflow', reply: parsed.reply || 'Nothing to build.', ok: true, note: 'nothing to build' };
  const built = toGraph(parsed.canvas, offered);
  const works = new Map(parsed.canvas.nodes.flatMap((n) => ((WORKS as readonly string[]).includes(String(n.work)) ? [[String(n.id), n.work as Work] as const] : [])));
  for (const id of pictureLookers(built.graph)) works.set(id, 'vision');
  let graph = built.graph;
  let keep: Set<string> | undefined;
  if (saved) {
    graph = onlyAsked(o.current!, graph, parsed.changed);
    if (!parsed.newModels) {
      const was = new Map(o.current!.nodes.map((n) => [n.id, n]));
      keep = new Set(graph.nodes.filter((n) => was.get(n.id)?.type === n.type && !(n.config?.model && named.includes(idOf(n.config.model)))).map((n) => n.id));
      graph = { ...graph, nodes: graph.nodes.map((n) => (keep!.has(n.id) ? { ...n, config: { ...n.config, model: was.get(n.id)!.config?.model, models: was.get(n.id)!.config?.models, auto: was.get(n.id)!.config?.auto } } : n)) };
    } else if (parsed.changed) {
      const said = new Set(parsed.changed);
      keep = new Set(o.current!.nodes.filter((n) => !said.has(n.id)).map((n) => n.id));
    }
    // No keys with "undefined" in them: the difference that is shown to the owner compares them.
    graph = JSON.parse(JSON.stringify(graph)) as CanvasGraph;
    validateGraph(graph);
  }
  const plan = planModels(graph, all, { ...rules, works, named, chatModel: o.modelId, ...(keep && { keep }) });
  return {
    id,
    name: (parsed.reply || 'Chat workflow').slice(0, 60),
    reply: parsed.reply || 'Here is your workflow.',
    graph: plan.graph,
    ok: !built.warnings.length,
    note: built.warnings.join('; ') || 'validated',
    models: plan.lines,
    modelNotes: plan.notes,
  };
}

/** The chat's web search: DuckDuckGo without a key (calmly, see services/search.ts); Wikipedia when it keeps refusing. */
async function searchWeb(query: string, signal: AbortSignal, paid = true): Promise<{ title: string; url: string; snippet: string }[]> {
  const { duckduckgo, SearchRefused, webSearch, searchSettings } = await import('../services/search.js');
  // The search service picked in Settings (with its key) goes first.
  const own = searchSettings().source;
  if ((paid && (own === 'brave' || own === 'tavily')) || own === 'searxng')
    try {
      const r = await webSearch(query, { source: own, count: 10 });
      if (r.length) return r.map((x) => ({ title: x.title, url: x.url, snippet: x.text.slice(0, 300) }));
    } catch {
      /* then the search without a key */
    }
  // R249: two Wikipedia pages with every search: the backup search gave calendars for "2026 Formula One standings".
  const wiki = webSearch(query, { source: 'wikipedia', count: 2 }).then(
    (r) => r.map((x) => ({ title: `${x.title} (Wikipedia)`, url: x.url, snippet: x.text.slice(0, 300) })),
    () => [],
  );
  try {
    const found = (await duckduckgo(query, 12, signal)).map((r) => ({ title: r.title, url: r.url, snippet: r.text.slice(0, 300) }));
    const extra = (await Promise.race([wiki, new Promise<never[]>((r) => setTimeout(() => r([]), 4000))])).filter((w) => !found.some((f) => f.url === w.url));
    return [...found.slice(0, 2), ...extra, ...found.slice(2)];
  } catch (e) {
    if (!(e instanceof SearchRefused)) throw e;
    return (await webSearch(query, { source: 'wikipedia', count: 6 })).map((r) => ({ title: `${r.title} (Wikipedia; the web search was busy)`, url: r.url, snippet: r.text.slice(0, 300) }));
  }
}

/**
 * Local models with a type tag, best first: by their Model test score for that kind of work, then the smaller (faster)
 * one. "code" only counts models the Model test saw write working code — a name alone is not enough to hand it files.
 */
async function tagged(ownerId: string, tag: 'code' | 'vision' | 'tools' | 'chat' | 'planning'): Promise<string[]> {
  return (await taggedSized(ownerId, tag)).map((f) => f.id);
}
/** R145: the scores come only from a trustworthy result of the new Model test (v2, not "low" sure); an old result
 *  counts as untested. "code" still needs a test that saw the model write working code. */
async function taggedSized(ownerId: string, tag: 'code' | 'vision' | 'tools' | 'chat' | 'planning'): Promise<{ id: string; size?: number }[]> {
  const user = need(ownerId);
  const access = allowedFor(user);
  const online = onlineInfo();
  const bench = byModel(getBench().results);
  const rows = usableRows(user, access).filter((r) => r.enabled && r.local && !/comfyui|decision/i.test(r.preset));
  const found: { id: string; score: number; size: number; bytes?: number }[] = [];
  for (const row of rows) {
    for (const info of await allowedModelsOf(row, access).catch(() => [])) {
      const id = `${row.id}/${info.model}`;
      if (!typeTagsOf({ providerId: row.id, model: info.model, preset: row.preset, info }, online).includes(tag)) continue;
      const r = bench.get(id);
      const score = tag === 'code' ? (trustedScore(r, 'code') ?? -1) : tag === 'tools' ? (trustedScore(r, 'tools') ?? 0) : trusted(r) ? r.rating : 0;
      if (tag === 'code' && score < 60) continue;
      found.push({ id, score, size: info.sizeBytes ?? 1e12, ...(info.sizeBytes && { bytes: info.sizeBytes }) });
    }
  }
  return found.sort((a, b) => b.score - a.score || a.size - b.size).map((f) => ({ id: f.id, ...(f.bytes && { size: f.bytes }) }));
}

/**
 * R124/R125: may Auto swap the model from Settings for this better-scoring one? Only when it fits on the fast card ALONE
 * (`fastRoom`: the free room on the first GPU), or is no bigger than the Settings model. Over two cards the slow one sets
 * the pace: gemma4:26b did 18 tok/s in a real chat with the RTX 3080 idle 96% of the time; a 9B on the 3080 does 107
 * (2026-12-19). Never a desk model (it has its own instructions) and never a much smaller model.
 */
export function autoMaySwap(cur: { id: string; bytes?: number }, to: { id: string; bytes?: number }, fastRoom?: number): boolean {
  if (/-desk(?:[-:]|$)/i.test(to.id) || !cur.bytes || !to.bytes) return false;
  if (to.bytes < cur.bytes * 0.7) return false;
  return to.bytes <= cur.bytes || (fastRoom !== undefined && to.bytes * 1.1 + 1024 ** 3 <= fastRoom);
}

/** R125: the free room on the first GPU itself. A route without a UUID is several GPUs together and does not count. */
export function firstGpuRoom(routes: { cpu: boolean; uuid?: string; freeBytes?: number }[]): number | undefined {
  return routes.find((x) => !x.cpu && x.uuid)?.freeBytes;
}

type BenchMap = Map<string, BenchResult>;
/**
 * R125/R126: the tested models Auto may take instead of `current`, best first: only models without content limits, in
 * every chat (a locked chat stays safe through its own rule). When the model from Settings has limits itself, any such
 * model is better (no 10-point rule).
 * R145: only on a trustworthy result of the new test (v2, `sure` not low): without one for the Settings model, Auto
 * keeps it (old scores ranked a 4 GB model above 35B ones). And never a clearly smaller model (under 70% of the
 * Settings model's size, `sizes`) unless it is better on the HARD items: easy ones do not tell a 2B from a 30B.
 */
export function swapCandidates(ids: string[], bench: BenchMap, tag: 'code' | 'chat', current: string, sizes: Map<string, number> = new Map()): { id: string; score: number; was: number }[] {
  const need = tag === 'code' ? ('code' as const) : undefined;
  const cur = bench.get(current);
  const curOk = trusted(cur, need);
  const mustSwap = !isOpenModel(current);
  if (!curOk && !mustSwap) return [];
  const sc = (r: BenchResult & { rating: number }) => (tag === 'code' ? (trustedScore(r, 'code') ?? 0) : r.rating);
  const was = curOk ? sc(cur) : 0;
  const out: { id: string; score: number; was: number }[] = [];
  for (const id of ids) {
    const r = bench.get(id);
    if (id === current || !trusted(r, need) || r.error || !isOpenModel(id)) continue;
    if (mustSwap || !cur ? r.rating < 50 : sc(r) < was + 10 || r.rating < (cur.rating ?? 0) - 5) continue;
    if (!betterOnHard(bench, id, current, sizes, need)) continue;
    out.push({ id, score: sc(r), was });
  }
  return out;
}
/** R145: a clearly smaller model (under 70% of the size) only when its hard items beat the Settings model's. */
export function betterOnHard(bench: BenchMap, id: string, current: string, sizes: Map<string, number>, b?: 'code'): boolean {
  const to = sizes.get(id);
  const from = sizes.get(current);
  if (!to || !from || to >= from * 0.7) return true;
  const h = hardPct(bench.get(id), b);
  const hc = hardPct(bench.get(current), b);
  return h !== undefined && hc !== undefined && h > hc;
}

/**
 * R120: Auto's pick from the Model test: a tested local model that scores clearly better (10+ points) for this kind of
 * work than the model from Settings (never instead of a cloud model). R126: then the user's own ratings have the last
 * word: a model that failed on this question, or keeps failing, gives way to another one (chooseRated).
 */
/** R303: who does HiveMind's jobs best among these, by the agent test: better than the model that works now, open, and
 *  fitting. A score of a few jobs, or under half of them right, picks nobody. */
export function agentCandidates(ids: string[], scores: Record<string, AgentScore>, current: string): { id: string; pct: number; was?: number }[] {
  const was = scores[current]?.asked >= AGENT_MIN ? scores[current].pct : undefined;
  return ids
    .filter((id) => id !== current && isOpenModel(id) && !/-desk(?:[-:]|$)/i.test(id) && scores[id]?.asked >= AGENT_MIN && scores[id].pct >= 50 && scores[id].pct > (was ?? 0))
    .map((id) => ({ id, pct: scores[id].pct, ...(was !== undefined && { was }) }))
    .sort((a, b) => b.pct - a.pct);
}

interface WorkAsk {
  /** The model that would do it now. */
  current?: string;
  /** Models that kept failing on this task. */
  not?: readonly string[];
  /** Pictures go along: only models that can see. */
  sees?: boolean;
  /** R348: tokens this turn has to read. */
  readTokens?: number;
}
/** R348: the memory of each card by its UUID (nvidia-smi, every 10 minutes); empty when the cards are on another machine. */
let cardTotals: { at: number; of: Promise<Map<string, number>> } | undefined;
function totalOf(): Promise<Map<string, number>> {
  if (!cardTotals || Date.now() - cardTotals.at > 600_000)
    cardTotals = { at: Date.now(), of: import('../engines/localEngine.js').then(async (m) => new Map([...((await m.smiOutput()) ?? '').matchAll(/(GPU-[\w-]+)\s*,\s*(\d+)/g)].map((x) => [x[1].toLowerCase(), Number(x[2]) * 1024 ** 2] as [string, number]))).catch(() => new Map()) };
  return cardTotals.of;
}
/** Is ComfyUI making something now, and on which card? A picture grows into all of that card (see freeLane). */
async function comfyCardBusy(user: User): Promise<string | undefined> {
  const id = getChatModelSettings(user.id).images.providerId;
  const name = await comfyGpuName(user).catch(() => undefined);
  if (!id || !name) return undefined;
  const p = await resolverFor(user)(id).catch(() => undefined);
  const late = new Promise<boolean>((r) => setTimeout(r, 2000, false).unref());
  return (await Promise.race([p?.adapter.busy?.().catch(() => false), late])) ? name : undefined;
}
/** R348: the cards of this server as they are now, as `seat` wants them. */
async function cardsNow(user: User, provider: ResolvedProvider, comfy: Promise<string | undefined>): Promise<CardNow[]> {
  const routes = (provider.baseUrl ? ((await routerStatus(provider.baseUrl, 5000).catch(() => null))?.routes ?? []) : []).filter((r) => !r.cpu);
  if (!routes.length) return [];
  const [totals, drawing] = await Promise.all([totalOf(), comfy]);
  return routes.map((r): CardNow => {
    const label = gpuLabel(r.name);
    const total = totals.get(r.uuid?.toLowerCase() ?? '');
    const taken = !!drawing && label.split(' + ').some((l) => drawing.includes(l));
    return { label, busy: r.busy, models: r.models.map((m) => ({ id: modelKey(m.model), bytes: m.vramBytes })), ...(total && { total }), ...(taken ? { free: 0 } : r.freeBytes !== undefined && { free: r.freeBytes }) };
  });
}
/** A candidate with the card it gets now. */
function seatNow(c: Candidate, model: string, cards: CardNow[], sizeBytes?: number): Candidate {
  const scale = Object.fromEntries((benchCards()?.cards ?? []).map((x) => [x.label, x]));
  const size = sizeBytes ?? c.size;
  return { ...seat({ ...c, id: modelKey(model), ...(size && { size }) }, cards, scale), id: c.id };
}
/** The tested models that may do this work: installed, allowed for this user, without content limits, and fitting a card. */
async function fitting(ownerId: string, work: WorkKind, level: PickLevel, o: WorkAsk): Promise<{ list: Candidate[]; together: (a: string, b: string) => boolean }> {
  const real = work === 'tools' || work === 'agent' ? withAgentJobs(realScores(), agentScores(getAgentRuns()), level) : realScores();
  const list = candidatesOf(work, level, byModel(getBench().results).values(), real).filter((c) => !o.not?.includes(c.id));
  if (o.current && mayPick(work, o.current) && !o.not?.includes(o.current) && !list.some((c) => c.id === o.current)) list.push({ id: o.current, ...(WORK_INFO[work].tools && { tools: toolsFact(undefined, level) }) });
  const user = need(ownerId);
  const resolve = resolverFor(user);
  const comfy = comfyCardBusy(user).catch(() => undefined);
  const sizes = new Map<string, number>();
  let single: number[] = [];
  const seen = await Promise.all(
    list.map(async (c): Promise<Candidate | undefined> => {
      const split = splitModelId(c.id);
      const provider = split && (await resolve(split.providerId).catch(() => undefined));
      if (!split || !provider || !(await available(ownerId, c.id).catch(() => false))) return undefined;
      if (o.sees && !(await canSee(ownerId, c.id).catch(() => false))) return undefined;
      const mi = await provider.modelInfo(split.model).catch(() => undefined);
      const cards = (provider.baseUrl ? ((await routerStatus(provider.baseUrl, 5000).catch(() => null))?.routes ?? []) : []).filter((r) => !r.cpu);
      const loaded = cards.some((r) => r.models.some((m) => modelKey(m.model) === modelKey(split.model)));
      // The router's free room counts what it can unload. A route over two cards counts too: the measured speed says what that costs.
      const rooms = cards.map((r) => r.freeBytes).filter((x): x is number => x !== undefined);
      single = cards.filter((r) => r.uuid).map((r) => r.freeBytes ?? 0);
      const bytes = mi?.sizeBytes ? mi.sizeBytes * 1.1 + 1024 ** 3 : undefined;
      if (bytes) sizes.set(c.id, bytes);
      // R304: a speed measured here says that it runs, also over two cards or partly on the processor (pickModel counts the time):
      // the best builder fell off the list whenever another model was on the card, and a hard figure went to a 14% model.
      if (!c.tps && c.id !== o.current && !loaded && bytes && rooms.length && bytes > Math.max(...rooms)) return undefined;
      const noTools = !!c.tools && (mi?.tools === false || NO_TOOLS.has(c.id));
      return { ...seatNow(c, split.model, await cardsNow(user, provider, comfy), mi?.sizeBytes), ...(noTools && { tools: toolsFact(undefined, level, false) }), ...(mi?.contextLength && { ctx: mi.contextLength }) };
    }),
  );
  // Both stay in when each has a card of its own.
  const together = (a: string, b: string) => single.some((x, i) => single.some((y, j) => i !== j && (sizes.get(a) ?? Infinity) <= x && (sizes.get(b) ?? Infinity) <= y));
  return { list: seen.filter((c): c is Candidate => !!c), together };
}
/** R301 F: the best tested model for one kind of work at the level of the task (packages/shared pickModel.ts). */
export async function bestForWork(ownerId: string, work: WorkKind, level: PickLevel, o: WorkAsk = {}): Promise<WorkChoice> {
  return choose(work, level, (await fitting(ownerId, work, level, o)).list, o.current, o.readTokens);
}
/** R318: who does a small role next to the main work (plan, check, look at pictures, help): packages/shared pickRole. */
export async function roleModel(ownerId: string, work: WorkKind, level: PickLevel, current: string, not?: readonly string[]): Promise<WorkBest | undefined> {
  if (!agentBestOn(ownerId)) return undefined;
  const { list } = await fitting(ownerId, work, level, { ...(not && { not }), ...(work === 'vision' && { sees: true }) });
  // The present one counts with its own test, also when the app would never choose it by itself.
  const mine = byModel(getBench().results).get(current);
  if (!list.some((c) => c.id === current)) {
    const c: Candidate = { id: current, ...(mine?.v === 2 && { cases: WORK_INFO[work].benches.flatMap((b) => (mine.scores as Partial<Record<string, { cases?: PickCase[] }>>)[b]?.cases ?? []), ...speedFacts(mine) }) };
    const split = splitModelId(current);
    const user = need(ownerId);
    const provider = split && (await resolverFor(user)(split.providerId).catch(() => undefined));
    list.push(split && provider ? seatNow(c, split.model, await cardsNow(user, provider, comfyCardBusy(user).catch(() => undefined))) : c);
  }
  return pickRole(work, level, list, current, WORK_MAX_MS[work]);
}
/** R318: a small model may drive the steps only when it passes the tools gate at this level. */
export function toolsOk(modelId: string, level: PickLevel): boolean {
  const r = byModel(getBench().results).get(modelId);
  return !NO_TOOLS.has(modelId) && toolsFact(r?.v === 2 ? r.scores.tools?.cases : undefined, level).ok;
}
/** R318: the text files of a project as they are now; call the result to put them back. */
function keepProject(ownerId: string, id: string): () => void {
  const p = getProject(need(ownerId), id);
  const was = projectTree(p).filter((f) => isTextPath(f.path)).map((f) => [f.path, readProjectText(p, f.path)] as const);
  return () => {
    const changes = was.flatMap(([path, text]) => (text === undefined || readProjectText(p, path) === text ? [] : [writeProjectFile(p, path, text)]));
    recordChanges(id, changes, 'chat');
  };
}
/** R303/R301 F: who builds in 3D and who looks at the result; for a builder the checker is chosen with it. */
async function pick3d(ownerId: string, work: 'build' | 'look', current?: string, o: { level?: PickLevel; not?: readonly string[]; sees?: boolean } = {}): Promise<WorkPick | undefined> {
  if (!agentBestOn(ownerId)) return undefined;
  const level = o.level ?? 'normal';
  const ask: WorkAsk = { ...o, ...(current && { current }) };
  if (work === 'look') {
    const c = await bestForWork(ownerId, 'check3d', level, ask);
    return c.pick && { model: c.pick.id, why: c.pick.why, choice: c };
  }
  const [b, l] = await Promise.all([fitting(ownerId, 'build3d', level, ask), fitting(ownerId, 'check3d', level, {})]);
  const pair = pickPair(level, b.list, l.list, { ...(current && { current }), maxMs: WORK_MAX_MS.build3d, ctx: WORK_INFO.build3d.ctx, together: b.together });
  return pair.build && { model: pair.build.id, why: pair.build.why, choice: { pick: pair.build, rows: rowsFor('build3d', level, b.list) }, ...(pair.check?.known && { check: pair.check }) };
}

/**
 * R348: a picture goes along. A model that cannot see may do the work after another one looked at the picture (chatAgent does
 * that by itself), but only when it is clearly better or done at least twice as soon, both loads and the look counted.
 */
export function readerPays(seeing: WorkBest | undefined, blind: WorkBest | undefined, eyes: WorkBest | undefined): boolean {
  const good = (p?: WorkBest): p is WorkBest => !!p?.known && !isOut(p.row) && (p.row.score ?? 0) >= GOOD_ENOUGH;
  if (!good(blind) || !good(eyes) || blind.id === seeing?.id) return false;
  return !good(seeing) || !equalTo(blind.row, [seeing.row]).length || seeing.row.ms >= 2 * (blind.row.ms + eyes.row.ms);
}

async function benchPick(ownerId: string, tag: 'code' | 'chat', current: string, questionId?: string, tools = false, o: { work?: WorkKind; level?: PickLevel; sees?: boolean; readTokens?: number } = {}): Promise<WorkPick | undefined> {
  const bench = byModel(getBench().results);
  const resolve = resolverFor(need(ownerId));
  const info = async (id: string) => {
    const split = splitModelId(id);
    const provider = split && (await resolve(split.providerId).catch(() => undefined));
    return { id, provider, bytes: split && provider ? (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes : undefined };
  };
  const mine = await info(current);
  if (!mine.bytes) return undefined;
  const mineBytes = mine.bytes;
  const rooms = new Map<string, Promise<number | undefined>>();
  const roomOf = (url?: string) => {
    if (!url) return Promise.resolve(undefined);
    if (!rooms.has(url)) rooms.set(url, routerStatus(url, 2000).then((rs) => firstGpuRoom(rs?.routes ?? []), () => undefined));
    return rooms.get(url)!;
  };
  const nm = (m: string) => m.split('/').slice(1).join('/') || m;
  const sized = await taggedSized(ownerId, tag);
  const ids = sized.map((s) => s.id);
  const sizes = new Map(sized.filter((s) => s.size).map((s) => [s.id, s.size!] as [string, number]));
  sizes.set(current, mineBytes);
  let base: WorkPick | undefined;
  const agents = tools ? agentScores(getAgentRuns()) : {};
  // R301 F: the best tested model for exactly this kind of work, at the level of the task ("Use the best one", on by itself).
  if (o.work && agentBestOn(ownerId)) {
    const level = o.level ?? 'normal';
    const ask: WorkAsk = { current, ...(o.readTokens && { readTokens: o.readTokens }) };
    let choice = await bestForWork(ownerId, o.work, level, { ...ask, ...(o.sees && { sees: true }) });
    if (o.sees && o.work !== 'vision') {
      const [blind, eyes] = await Promise.all([bestForWork(ownerId, o.work, level, ask), bestForWork(ownerId, 'vision', 'normal', { sees: true })]);
      if (readerPays(choice.pick, blind.pick, eyes.pick)) choice = blind;
    }
    // Not tested at this level: the present choice stays, and that is said.
    if (choice.pick) base = { model: choice.pick.known ? choice.pick.id : current, why: choice.pick.why, choice };
  }
  // R149: a Settings model without content limits is the user's own choice and is never swapped on test scores (one easy
  // exercise once gave a 4 GB model "100% for coding" and it pushed theirs out); the user's ratings below still count.
  const swaps = base || isOpenModel(current) ? [] : swapCandidates(ids, bench, tag, current, sizes);
  // R303: for work with tools the agent score comes before the general one.
  if (tools) swaps.sort((a, b) => (agents[b.id]?.pct ?? -1) - (agents[a.id]?.pct ?? -1));
  for (const c of swaps) {
    const to = await info(c.id);
    if (!autoMaySwap(mine, to, await roomOf(to.provider?.baseUrl))) continue;
    if (!(await available(ownerId, c.id).catch(() => false))) continue;
    base = { model: c.id, why: `Model test: ${nm(c.id)} scores ${c.score}% for ${tag === 'code' ? 'coding' : 'this'} (${nm(current)}: ${c.was}%)` };
    break;
  }
  const tally = tallies(ownerId, tag);
  const failed = questionId ? failedOn(ownerId, questionId) : new Set<string>();
  const now = base?.model ?? current;
  if (!failed.has(now) && !avoided(tally.get(now))) return base;
  // Another model is wanted: every unrestricted one that runs on the fast card alone (or is no bigger than the Settings
  // model), also smaller ones: a small model that answers beats a bigger one that went wrong.
  // R145: only models with a trustworthy new-test result, and a clearly smaller one only when it is better on the hard items.
  const pool: string[] = [];
  for (const id of new Set([...ids, current])) {
    const r = bench.get(id);
    if (!isOpenModel(id) || r?.error || (id !== current && !(trusted(r, tag === 'code' ? 'code' : undefined) && r.rating >= 50))) continue;
    if (id !== current) {
      const to = await info(id);
      const small = !!to.bytes && to.bytes <= mineBytes && !/-desk(?:[-:]|$)/i.test(id);
      if (!small && !autoMaySwap(mine, to, await roomOf(to.provider?.baseUrl))) continue;
      if (to.bytes && !betterOnHard(bench, id, current, new Map([[id, to.bytes], [current, mineBytes]]), tag === 'code' ? 'code' : undefined)) continue;
    }
    if (await available(ownerId, id).catch(() => false)) pool.push(id);
  }
  const pick = chooseRated({ base: now, pool, tally, failed });
  return pick.why ? { model: pick.model, why: pick.why } : base;
}

/** R69: embeds with the owner's chosen Ollama embedding model (on the CPU: no GPU turn, never waits for ComfyUI). */
export function memoryEmbedder(ownerId: string): Embedder {
  return async (modelId, texts, signal) => {
    const split = splitModelId(modelId);
    if (!split) throw new Error(`No embedding model ("${modelId}")`);
    const p = await resolverFor(need(ownerId))(split.providerId);
    if (!p.adapter.embed) throw new Error('That provider has no embeddings (pick an Ollama model)');
    return p.adapter.embed(split.model, texts, signal);
  };
}

/** R69: the memories for one turn; new pieces without a vector yet are embedded in the background for next time. */
export async function recallFor(ownerId: string, lock: 'locked' | 'unlocked', text: string, o: { chatId?: string; topic?: string; pictures?: boolean } = {}) {
  const embed = memorySearchSettings(ownerId).model ? memoryEmbedder(ownerId) : undefined;
  const items = await recallMemories(ownerId, lock, text, { ...o, ...(embed && { embed }) });
  // At most once a minute per user: the pieces saved since (facts, finished turns, archived chats) get their vectors.
  if (embed && Date.now() - (lastIndex.get(ownerId) ?? 0) > 60_000) {
    lastIndex.set(ownerId, Date.now());
    void indexMemory(ownerId, embed).catch(() => {});
  }
  return items;
}
const lastIndex = new Map<string, number>();

/** The production ChatAgentDeps. Tests inject their own instead. */
const chatMemory: NonNullable<ChatAgentDeps['chatMemory']> = {
  index: (ownerId, lock) => memoryIndex(ownerId, lock),
  read: (ownerId, lock, file) => {
    for (const s of readableSpaces(lock)) {
      const f = readFact(ownerId, s, file);
      if (f) return `# ${f.name}\n${f.description ? `${f.description}\n` : ''}\n${f.body}`;
    }
    return undefined;
  },
  save: (ownerId, lock, f) => saveFact(ownerId, lock, f).file,
  forget: (ownerId, lock, file) => readableSpaces(lock).some((s) => forgetFact(ownerId, s, file)),
  // R48: facts code caught this turn, saved in the chat's own space (deduplicated against all it can see).
  catch: (ownerId, lock, caught) => addCaught(ownerId, lock, caught, knownLines(ownerId, lock)),
  // R216: what it learned from its own 3D models. A locked chat never sees what an unlocked one learned.
  lessons: {
    own: (ownerId, lock) => parseLessons(readFact(ownerId, lock, LESSONS_FILE)?.body ?? ''),
    all: (ownerId, lock) => readableSpaces(lock).flatMap((s) => parseLessons(readFact(ownerId, s, LESSONS_FILE)?.body ?? '')),
    save: (ownerId, lock, list) => {
      if (list.length) saveFact(ownerId, lock, { name: LESSONS_NAME, description: LESSONS_ABOUT, body: lessonsBody(list), file: LESSONS_FILE });
      else forgetFact(ownerId, lock, LESSONS_FILE);
    },
  },
};

export function defaultChatDeps(): ChatAgentDeps {
  return {
    // A HiveMind link from an answer, opened on HiveMind itself (loopback): the status it gives (R26).
    checkUrl: async (path) => {
      const { config } = await import('../config.js');
      const r = await fetch(`http://127.0.0.1:${config.port}${path}`, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      await r.body?.cancel().catch(() => {});
      return r.status;
    },
    // R40: the chat model loads again while nothing else holds its GPU (after the last picture check), so the next step
    // does not wait for it. Never while a GPU job (ComfyUI, the checker) holds the lock.
    warmChat: async (ownerId, modelId, numCtx) => {
      const split = splitModelId(modelId);
      if (!split || isDesk(split.model)) return;
      const p = await resolverFor(need(ownerId))(split.providerId).catch(() => undefined);
      if (!p?.local || !p.adapter.warm || (p.exclusive !== false && hostBusy(p.hostKey))) return;
      await p.adapter.warm(split.model, '10m', numCtx);
    },
    // R212: what the model was made for and what is free on the server right now.
    memoryLimits: async (ownerId, modelId) => {
      const split = splitModelId(modelId);
      if (!split || isDesk(split.model)) return undefined;
      const p = await resolverFor(need(ownerId))(split.providerId).catch(() => undefined);
      const info = p?.local ? await p.adapter.modelInfo?.(split.model).catch(() => undefined) : undefined;
      const l = limitsFromInfo(info);
      const free = freeMemory();
      return l && { ...l, ...(free !== undefined && { free }) };
    },
    // R236: this owner's chat only (listMessages refuses a chat of someone else).
    chatMessages: (ownerId, chatId) => messagesOfAnyChat(ownerId, chatId),
    settings: (ownerId) => getChatModelSettings(ownerId),
    stream: streamModel,
    context,
    pictures,
    canSee,
    available,
    problem: (message: string) => logError({ source: 'server', message }),
    whyUnavailable,
    tagged,
    benchPick,
    pick3d,
    bestForWork,
    roleModel,
    toolsOk: (ownerId, id, level) => !agentBestOn(ownerId) || toolsOk(id, level),
    keepProject,
    noteReal,
    codeScore: (id) => trustedScore(byModel(getBench().results).get(id), 'code'),
    modelCatalog: async (ownerId) => (await import('./modelCatalog.js')).buildCatalog(need(ownerId)),
    designWorkflow,
    chatMemory,
    chatArchive: { search: (ownerId, lock, q) => searchArchive(ownerId, lock, q), read: (ownerId, lock, id) => readArchived(ownerId, lock, id) },
    recall: recallFor,
    // R179: vault values in tool output are hidden before the model or the events get them.
    skillCallAfterYes,
    tools: (o) =>
      withHelpers(o, redactTools(o.ownerId, chatTools({
        user: need(o.ownerId),
        chat: o.chat,
        model: o.model,
        chatPictures: o.chatPictures,
        ...(o.scope && { scope: o.scope }),
        ...(o.hivebotUnlocked && { hivebotUnlocked: o.hivebotUnlocked }),
        ...(o.pictureInfo && { pictureInfo: o.pictureInfo }),
        ...(o.onEvent && { onEvent: o.onEvent }),
        designWorkflow,
        workflowTrouble,
        reviewShots: o.reviewShots,
        lookAt: o.lookAt,
        writeCode: o.writeCode,
        // R313: a test never uses a search service that is paid per question.
        searchWeb: isTestUser(o.ownerId) ? (q, signal) => searchWeb(q, signal, false) : searchWeb,
        installLora: async (x) => {
          const user = need(o.ownerId);
          const providerId = getChatModelSettings(o.ownerId).images.providerId;
          const unlocked = o.chat.lock === 'unlocked';
          const family = x.family ?? x.candidate?.family ?? pictureFamily(o.ownerId);
          // An installed LoRA that fits is used first — never a download of what is already there (it found
          // Gengar_Pokemon-000006 and still tried to install a new one).
          // R139: only the ones this chat may use: a hidden one was called "installed" and then never found.
          if (!x.candidate) {
            const all = await loraEntries(user, providerId, x.subject).catch(() => undefined);
            const cat = all && { ...all, loras: all.loras.filter((l) => unlocked || !loraLocked(o.ownerId, l.name)) };
            const have = cat ? matchLoras(x.subject, cat.loras)[0] : undefined;
            if (have) return { name: have.lora.name, page: '', sizeBytes: 0, triggers: have.lora.triggers, family: have.lora.family, source: 'installed' as const };
          }
          // R150: a subject is searched with simpler spellings too ("nidokingillustrious"); only the ones of the family.
          const candidates = x.candidate
            ? [x.candidate]
            : (await findLoras({ subject: x.subject, family, sfw: !unlocked, civitaiKey: civitaiKey(o.ownerId), hfToken: hfToken(), signal: x.signal })).list.filter((c) => c.fits);
          if (!candidates.length) return undefined;
          // Only through ComfyUI's own API (LoRA Manager), into loras/HiveMind/ — HiveMind has no ComfyUI folder.
          return usable(o.ownerId, unlocked, await findAndDownloadLora({ subject: x.subject, family, comfyUrl: baseUrlOf(providerId), sfw: !unlocked, hfToken: hfToken(), civitaiKey: civitaiKey(o.ownerId), signal: x.signal, candidates, ...lockAware(o.ownerId, unlocked), ...(x.skip && { skip: x.skip }) }));
        },
        loraSearch: {
          find: async (x) => {
            const family = x.family ?? pictureFamily(o.ownerId);
            return { family, ...(await findLoras({ subject: x.subject, family, sfw: o.chat.lock !== 'unlocked', civitaiKey: civitaiKey(o.ownerId), hfToken: hfToken(), signal: x.signal })) };
          },
          fromLink: (link, signal) => candidateFromLink(link, { sfw: o.chat.lock !== 'unlocked', civitaiKey: civitaiKey(o.ownerId), hfToken: hfToken(), signal }),
        },
      }))),
    progress: fileProgressStore(),
    pictureCheck: {
      ready: pictureCheckInstalled,
      check: (ownerId, batch, o) => checkOwnPictures(need(ownerId), batch, o),
      references: async (ownerId, chat, subject, count, signal) => {
        const user = need(ownerId);
        const got = await downloadImages(await searchImages(subject, { signal }), count, { signal });
        const paths: string[] & { from?: string[] } = got.map((g, i) => writeUnique(`chats/${chat.id}/reference-${i + 1}.${g.ext}`, g.data, user.id, { hidden: chat.lock === 'unlocked' }));
        paths.from = got.map((g) => g.url);
        return paths;
      },
      // R72: the references saved in this chat earlier (a later "check picture N" compares with them).
      referenceFiles: (ownerId, chat) => {
        const user = need(ownerId);
        try {
          return readdirSync(safePath(`chats/${chat.id}`))
            .filter((f) => /^reference-\d+( \(\d+\))?\.\w+$/.test(f))
            .map((f) => `chats/${chat.id}/${f}`)
            .filter((p) => mayUseFile(user, p, { run: true }));
        } catch {
          return [];
        }
      },
    },
    projectNow: (ownerId, chat, scope, id) => projectNowOf({ user: need(ownerId), chat, scope, ...(id && { id }) }),
    // R29: the pictures the project this chat works on already holds (the newest project in scope).
    projectPictures: (ownerId, scope, lock = 'locked') => {
      const p = listProjects({ ...need(ownerId), space: lock }).filter((x) => projectInScope(x, scope)).at(0);
      return p ? { name: p.name, count: projectTree(p).filter((f) => isPictureFile(f.path)).length } : undefined;
    },
    freeGpu,
    checkerRoom,
    checkerTurn,
    gpuBusy,
    isGpuModel,
    gpuTrouble,
    modelSize: async (ownerId, modelId) => {
      const i = await info(ownerId, modelId).catch(() => undefined);
      const size = (i?.mi as { size?: number; sizeBytes?: number } | undefined)?.size ?? (i?.mi as { sizeBytes?: number } | undefined)?.sizeBytes;
      return typeof size === 'number' && size > 0 ? size : undefined;
    },
    noTools: {
      load: () => {
        const raw = getSetting('chat.noToolsModels');
        const list: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.slice(0, 50) : [];
      },
      save: (entries) => setSetting('chat.noToolsModels', JSON.stringify(entries.slice(0, 50))),
    },
    // R101: a normal chat sees only the preferred picture model and HiveMind's own LoRAs; a hidden chat sees everything.
    imageModels: async (ownerId, hidden) => forLock(await listImageModels(need(ownerId), getChatModelSettings(ownerId).images.providerId), { unlocked: !!hidden, preferred: getChatModelSettings(ownerId).images.preferred, locked: (n) => loraLocked(ownerId, n) }),
    loraInfo: async (ownerId, name, hidden) => {
      if (!hidden && loraLocked(ownerId, name.includes('/') ? name : `HiveMind/${name}`)) throw new Error(`There is no LoRA "${name}" — use list_image_models to find the exact name`);
      return loraInfo(need(ownerId), getChatModelSettings(ownerId).images.providerId, name);
    },
    // R74: the LoRA's Civitai card (cached in the DB; read once from civitai.com / civitai.red).
    loraCard: (ownerId, name, o) =>
      loraCardFor(ownerId, name, {
        comfyUrl: baseUrlOf(getChatModelSettings(ownerId).images.providerId),
        key: civitaiKey(ownerId),
        sfw: o.sfw,
        hidden: !o.sfw,
        ...(o.versionId && { versionId: o.versionId }),
        ...(o.modelId && { modelId: o.modelId }),
        ...(o.signal && { signal: o.signal }),
      }),
    imageCatalog: async (ownerId, request, hidden) => forLock(await loraEntries(need(ownerId), getChatModelSettings(ownerId).images.providerId, request), { unlocked: !!hidden, preferred: getChatModelSettings(ownerId).images.preferred, locked: (n) => loraLocked(ownerId, n) }),
    // ComfyUI frees its VRAM after a picture job — unless more pictures wait for the GPU: they go next, model loaded.
    releaseImages: async (ownerId) => {
      const id = getChatModelSettings(ownerId).images.providerId;
      const comfy = id ? await resolverFor(need(ownerId))(id).catch(() => undefined) : undefined;
      if (comfy && hostWaitingFor(comfy.hostKey, 'comfyui')) return;
      await freeComfy(id);
    },
    // Only through ComfyUI's own API (its LoRA Manager extension), into loras/HiveMind/ — never a folder path.
    downloadLora: async (ownerId, o) =>
      usable(ownerId, !o.sfw, await findAndDownloadLora({ ...(o.candidate && { candidates: [o.candidate] }), subject: o.subject, family: o.family, comfyUrl: baseUrlOf(getChatModelSettings(ownerId).images.providerId), sfw: o.sfw, hfToken: hfToken(), civitaiKey: civitaiKey(ownerId), signal: o.signal, ...lockAware(ownerId, !o.sfw) })),
    // R168: what could be downloaded (nothing is): offered to the user first. Only LoRAs of the model's family.
    findLora: async (ownerId, o) =>
      (await findLoras({ subject: o.subject, family: o.family, sfw: o.sfw, civitaiKey: civitaiKey(ownerId), hfToken: hfToken(), signal: o.signal })).list.filter((c) => c.fits),
    mesh3d: mesh3dDep(need),
    draft3d: () => (anyShapeReady() ? (ownerId, src, o) => draftShape(src, { ...o, turn: (t) => draftTurn(need(ownerId), t) }) : undefined),
    makeImages: (o) =>
      makeImages({
        user: need(o.ownerId),
        chatId: o.chat.id,
        settings: getChatModelSettings(o.ownerId).images,
        prompts: o.prompts,
        ...(o.reference && { reference: o.reference }),
        ...(o.style && { style: o.style }),
        hidden: o.chat.lock === 'unlocked',
        ...(o.keepLoaded && { keepLoaded: true }),
        ...(o.shareGpu && { shareGpu: true }),
        ...(o.firstNumber && { firstNumber: o.firstNumber }),
        signal: o.signal,
        onStatus: o.onStatus,
        onImage: o.onImage,
      }),
  };
}
