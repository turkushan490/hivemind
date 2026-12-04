// Real wiring for the chat agent (chatAgent.ts stays pure and testable; this module holds the DB/provider imports).
// - settings: the owner's Settings → Chat row.
// - stream: the existing provider streaming path (providers.ts resolverFor → adapter.stream), reused as-is.
// - designWorkflow: a MINIMAL talk&build — it designs and validates a workflow with the Builder, but does not yet
//   persist or run it. TODO(talk&build): save the canvas (canvases table) and run it via startRun + subscribe so the
//   `workflow` event can carry a real runId and the `verify` event can reflect a real run, like /api/builder does.
import { randomUUID } from 'node:crypto';
import type { ModelInfo } from '@hivemind/shared';
import { db } from '../db/index.js';
import { builderSystemPrompt, builderUserPrompt, parseReply, toGraph } from '../builder/index.js';
import type { ChatMessage, ChatRequest, StreamChunk } from '../providers/types.js';
import type { User } from '../api/auth.js';
import { allowedFor } from '../services/access.js';
import { allowedModelsOf, resolverFor, usableRows } from '../api/providers.js';
import { splitModelId } from '../services/v1Models.js';
import type { ChatAgentDeps, WorkflowDesign } from './chatAgent.js';
import { getChatModelSettings } from './chatModelSettings.js';

const userById = (id: string): User | undefined => db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) as User | undefined;

/** The models this user may use (Settings → Access), for the Builder to choose from. */
async function allModels(user: User): Promise<ModelInfo[]> {
  const access = allowedFor(user);
  const rows = usableRows(user, access).filter((r) => r.enabled);
  const lists = await Promise.allSettled(rows.map((r) => allowedModelsOf(r, access)));
  return lists.flatMap((l) => (l.status === 'fulfilled' ? l.value : []));
}

/** Stream one "providerId/model" through the real provider adapter (same path /v1 uses). */
async function* streamModel(ownerId: string, modelId: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
  const split = splitModelId(modelId);
  if (!split) throw new Error(`No model chosen for this level — set one in Settings → Chat (got "${modelId || '(empty)'}").`);
  const user = userById(ownerId);
  if (!user) throw new Error(`Unknown owner "${ownerId}"`);
  const provider = await resolverFor(user)(split.providerId);
  yield* provider.adapter.stream({ ...req, model: split.model }, signal);
}

/** Collect a model's full text answer (no streaming to the caller): used to design a workflow. */
async function completeText(ownerId: string, modelId: string, messages: ChatMessage[], signal: AbortSignal): Promise<string> {
  const req: ChatRequest = { model: modelId, messages, json: true, temperature: 0.2, think: false, maxTokens: 8192 };
  let out = '';
  for await (const chunk of streamModel(ownerId, modelId, req, signal)) if (chunk.type === 'token') out += chunk.text;
  return out;
}

/** Minimal talk&build: design + validate a workflow. See the TODO at the top of this file for persistence/running. */
async function designWorkflow(o: { ownerId: string; modelId: string; message: string; signal: AbortSignal }): Promise<WorkflowDesign> {
  const user = userById(o.ownerId);
  if (!user) throw new Error(`Unknown owner "${o.ownerId}"`);
  const models = await allModels(user);
  const messages: ChatMessage[] = [
    { role: 'system', content: builderSystemPrompt(models) },
    { role: 'user', content: builderUserPrompt(o.message, undefined) },
  ];
  const text = await completeText(o.ownerId, o.modelId, messages, o.signal);
  const parsed = parseReply(text);
  const id = `chat-wf-${randomUUID().slice(0, 8)}`;
  if (!parsed.canvas) {
    const reply = parsed.questions?.length ? `${parsed.reply || 'A few questions first:'}\n- ${parsed.questions.join('\n- ')}` : parsed.reply || 'Nothing to build.';
    return { id, name: 'Chat workflow', reply, ok: true, note: parsed.questions?.length ? 'asked clarifying questions' : 'nothing to build' };
  }
  const { graph, warnings } = toGraph(parsed.canvas, models);
  const name = (parsed.reply || 'Chat workflow').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Chat workflow';
  return {
    id,
    name,
    reply: parsed.reply || 'Here is your workflow.',
    graph,
    ok: warnings.length === 0,
    note: warnings.length ? `built with warnings: ${warnings.join('; ')}` : 'the workflow validated',
  };
}

/** The production ChatAgentDeps. Tests inject their own instead. */
export function defaultChatDeps(): ChatAgentDeps {
  return {
    settings: (ownerId) => getChatModelSettings(ownerId),
    stream: streamModel,
    designWorkflow,
    // TODO(attachments): render skill/project/memory/file text here so it is injected into the model context.
  };
}
