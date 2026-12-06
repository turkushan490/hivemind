// Real wiring for the chat agent (chatAgent.ts stays pure and testable; this module holds the DB/provider imports).
// Locked chats only ever see normal data; an unlocked chat of an unlocked owner may also use their locked skills,
// hidden memory and hidden files — exactly like a hidden workflow's run.
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { Chat, ChatAttachment } from '@hivemind/shared';
import { seesPictures } from '@hivemind/shared';
import { db, getSetting, setSetting } from '../db/index.js';
import { builderSystemPrompt, builderUserPrompt, parseReply, toGraph } from '../builder/index.js';
import type { ChatMessage, ChatRequest, StreamChunk } from '../providers/types.js';
import type { User } from '../api/auth.js';
import { allowedFor } from '../services/access.js';
import { allowedModelsOf, gpuFreerFor, resolverFor, usableRows } from '../api/providers.js';
import { holdHost, hostBusy, hostHolder } from '../engine/run.js';
import { splitModelId } from '../services/v1Models.js';
import { skillsForRun } from '../services/skills.js';
import { read as readMemory, tree as memoryTree } from '../services/memoryFiles.js';
import { getProject, projectTree, readProjectText } from '../services/projects.js';
import { readOwnFile } from '../services/files.js';
import { isUnlocked } from '../services/unlock.js';
import type { ChatAgentDeps, Picture, TurnContext, WorkflowDesign } from './chatAgent.js';
import { getChatModelSettings } from './chatModelSettings.js';
import { freeComfy, listImageModels, loraEntries, loraInfo, makeImages } from './chatImages.js';
import { findAndDownloadLora } from './loraDownload.js';
import { comfyDir } from '../lab/imageLora.js';
import { token as hfToken } from '../lab/hf.js';
import { civitaiKey } from '../api/chatSettings.js';
import { chatTools } from './chatTools.js';
import { fileProgressStore } from '../services/chatProgress.js';

const userById = (id: string): User | undefined => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as User | undefined;
const need = (id: string): User => {
  const u = userById(id);
  if (!u) throw new Error(`Unknown owner "${id}"`);
  return u;
};
/** An unlocked chat sees the hidden part only while its owner is unlocked too. */
const hiddenOk = (user: User, chat: Chat) => chat.lock === 'unlocked' && isUnlocked(user as Parameters<typeof isUnlocked>[0]);

/** Stream one "providerId/model" through the real provider adapter (same path /v1 uses). */
async function* streamModel(ownerId: string, modelId: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
  const split = splitModelId(modelId);
  if (!split) throw new Error(`No model set (got "${modelId || '(empty)'}") — pick one in Settings → Chat.`);
  const user = need(ownerId);
  const provider = await resolverFor(user)(split.providerId);
  // CPU-only servers, cloud models and servers that run side by side need no turn on the GPU.
  // A CPU-only call (the picture checker) runs next to ComfyUI: it never waits for or takes the GPU.
  if (!provider.local || provider.exclusive === false || req.cpu) {
    yield* provider.adapter.stream({ ...req, model: split.model }, signal);
    return;
  }
  // A GPU model takes its turn on that machine's GPU like a workflow does: it waits while ComfyUI (pictures),
  // training or another model works, and frees the GPU (other servers unload) before it loads — and a picture job
  // later frees it again, so the two never fight over the memory.
  const busy = hostBusy(provider.hostKey) ? (hostHolder(provider.hostKey) ?? 'another job') : undefined;
  if (busy) yield { type: 'note', text: `Waiting for the GPU — ${busy} is using it…` };
  const release = await holdHost(provider.hostKey, { signal, label: 'Chat' });
  try {
    const bytes = (await provider.modelInfo(split.model).catch(() => undefined))?.sizeBytes;
    await gpuFreerFor(user)(provider.hostKey, split.providerId, { model: split.model, ...(bytes && { bytes }) }).catch(() => {});
    yield* provider.adapter.stream({ ...req, model: split.model }, signal);
  } finally {
    release();
  }
}

/** A GPU model whose GPU something else holds right now (ComfyUI drawing, training, another model): the director steps in. */
async function gpuBusy(ownerId: string, modelId: string): Promise<boolean> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  if (!provider.local || provider.exclusive === false) return false;
  return hostBusy(provider.hostKey);
}

/** A model on a local server that shares its GPU (not CPU-only, not side by side): ComfyUI can unload it. */
async function isGpuModel(ownerId: string, modelId: string): Promise<boolean> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  return !!provider.local && provider.exclusive !== false && !/(^|\/)hivemind-desk-/i.test(split.model);
}

/** Take a GPU model off the GPU right away (a CPU or cloud model: nothing to do). */
async function freeGpu(ownerId: string, modelId: string): Promise<boolean> {
  const split = splitModelId(modelId);
  if (!split) return false;
  const provider = await resolverFor(need(ownerId))(split.providerId);
  if (!provider.local || provider.exclusive === false || !provider.adapter.unload) return false;
  await provider.adapter.unload(split.model);
  return true;
}

const CAP = 24_000;
const cut = (s: string, n = CAP) => (s.length > n ? `${s.slice(0, n)}\n…(cut off)` : s);

/** Skills as rules; projects, memory, files and workflows as reference text. */
async function context(ownerId: string, chat: Chat, attachments: ChatAttachment[]): Promise<TurnContext> {
  const user = need(ownerId);
  const hidden = hiddenOk(user, chat);
  const skills = skillsForRun(user, { hidden });
  const out: TurnContext = { skills: [], notes: [] };
  for (const a of attachments) {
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
        const p = getProject(user, a.id);
        const files = projectTree(p).filter((f) => !(f as { dir?: boolean }).dir);
        const readme = files.find((f) => /(^|\/)readme(\.md)?$/i.test(f.path) || /notes?\.md$/i.test(f.path));
        const body = readme ? readProjectText(p, readme.path) ?? '' : '';
        out.notes.push({ kind: 'project', name: a.name, text: cut(`Files:\n${files.slice(0, 200).map((f) => `- ${f.path}`).join('\n')}${body ? `\n\n${readme!.path}:\n${body}` : ''}`) });
      } else if (a.kind === 'file') {
        if (/\.(png|jpe?g|webp|gif)$/i.test(a.id)) continue;
        const data = readOwnFile(user, a.id, { run: hidden });
        out.notes.push({ kind: 'file', name: a.name, text: cut(data.toString('utf8')) });
      } else if (a.kind === 'workflow') {
        out.notes.push({ kind: 'workflow', name: a.name, text: `The user's workflow "${a.name}" (id ${a.id}).` });
      }
    } catch (e) {
      out.notes.push({ kind: 'missing', name: a.name, text: `Could not read it: ${(e as Error).message}` });
    }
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

async function designWorkflow(o: { ownerId: string; modelId: string; message: string; signal: AbortSignal }): Promise<WorkflowDesign> {
  const user = need(o.ownerId);
  const models = await allModels(user);
  const messages: ChatMessage[] = [
    { role: 'system', content: builderSystemPrompt(models) },
    { role: 'user', content: builderUserPrompt(o.message, undefined) },
  ];
  let text = '';
  for await (const c of streamModel(o.ownerId, o.modelId, { model: o.modelId, messages, json: true, temperature: 0.2, think: false, maxTokens: 8192 }, o.signal)) if (c.type === 'token') text += c.text;
  const parsed = parseReply(text);
  const id = `chat-wf-${randomUUID().slice(0, 8)}`;
  if (!parsed.canvas) return { id, name: 'Chat workflow', reply: parsed.reply || 'Nothing to build.', ok: true, note: 'nothing to build' };
  const { graph, warnings } = toGraph(parsed.canvas, models);
  return { id, name: (parsed.reply || 'Chat workflow').slice(0, 60), reply: parsed.reply || 'Here is your workflow.', graph, ok: !warnings.length, note: warnings.join('; ') || 'validated' };
}

/** The production ChatAgentDeps. Tests inject their own instead. */
export function defaultChatDeps(): ChatAgentDeps {
  return {
    settings: (ownerId) => getChatModelSettings(ownerId),
    stream: streamModel,
    context,
    pictures,
    canSee,
    available,
    designWorkflow,
    tools: (o) => chatTools({ user: need(o.ownerId), chat: o.chat, model: o.model, chatPictures: o.chatPictures, designWorkflow, reviewShots: o.reviewShots, writeCode: o.writeCode }),
    progress: fileProgressStore(),
    freeGpu,
    gpuBusy,
    isGpuModel,
    modelSize: async (ownerId, modelId) => {
      const i = await info(ownerId, modelId).catch(() => undefined);
      const size = (i?.mi as { size?: number; sizeBytes?: number } | undefined)?.size ?? (i?.mi as { sizeBytes?: number } | undefined)?.sizeBytes;
      return typeof size === 'number' && size > 0 ? size : undefined;
    },
    noTools: {
      load: () => {
        const raw = getSetting('chat.noToolsModels');
        return raw ? (JSON.parse(raw) as string[]).filter((m) => typeof m === 'string').slice(0, 50) : [];
      },
      save: (models) => setSetting('chat.noToolsModels', JSON.stringify(models.slice(0, 50))),
    },
    imageModels: (ownerId) => listImageModels(need(ownerId), getChatModelSettings(ownerId).images.providerId),
    loraInfo: (ownerId, name) => loraInfo(need(ownerId), getChatModelSettings(ownerId).images.providerId, name),
    imageCatalog: (ownerId, request) => loraEntries(need(ownerId), getChatModelSettings(ownerId).images.providerId, request),
    releaseImages: (ownerId) => freeComfy(getChatModelSettings(ownerId).images.providerId),
    downloadLora: async (ownerId, o) => {
      const dir = comfyDir();
      // Without ComfyUI's folder in the container there is nowhere to put a LoRA.
      if (!dir) throw new Error("ComfyUI's folder is not mounted in HiveMind (/comfyui), so a LoRA cannot be added");
      return findAndDownloadLora({ subject: o.subject, family: o.family, comfyDir: dir, sfw: o.sfw, hfToken: hfToken(), civitaiKey: civitaiKey(ownerId), signal: o.signal });
    },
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
        ...(o.firstNumber && { firstNumber: o.firstNumber }),
        signal: o.signal,
        onStatus: o.onStatus,
        onImage: o.onImage,
      }),
  };
}
