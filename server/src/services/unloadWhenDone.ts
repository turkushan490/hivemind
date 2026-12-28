// R296: "Unload the model when done" is on in every chat, so before a chat's model leaves the GPU this looks whether
// anything else on this server still needs it. The chats themselves (running turns, waiting messages) are api/chats.ts's.
import { backgroundJobsRunning } from '../agent/chatAgent.js';
import { originOf, resolverFor } from '../api/providers.js';
import type { User } from '../api/auth.js';
import { db } from '../db/index.js';
import { hostHolding, hostWaitingFor } from '../engine/run.js';
import { liveRunsUsing } from '../events/runs.js';
import { isDeskModel, localName } from '../providers/ollama.js';
import { modelUse, TALK_END_MS, talkActive } from './gpuPriority.js';
import { warmInfo } from './keepWarm.js';
import { nightGpuBusy } from './nightGpu.js';
import { splitModelId } from './v1Models.js';
import { workRunning } from './workTracker.js';

/**
 * May this model leave the GPU now? 'keep' = never (a desk model, or one a workflow keeps loaded); 'wait' = something
 * uses it, look again later; 'free' = nobody does. `since` = when the chat's own answer ended: a later call is someone else's.
 */
export async function modelNeeded(user: User, modelId: string, since: number): Promise<'keep' | 'wait' | 'free'> {
  const split = splitModelId(modelId);
  if (!split) return 'keep';
  const p = await resolverFor(user)(split.providerId).catch(() => undefined);
  const model = localName(split.model);
  if (isDeskModel(model.split('/').pop()!) || (p?.baseUrl && warmInfo(p.baseUrl, model))) return 'keep';
  // HiveBot and API calls do not say which model comes next; a conversation (HiveBot or spoken) counts for 75 s after its
  // last message; picture jobs that outlived their turn check with a model; the tests, training and night jobs too.
  const work = workRunning();
  if (work.hivebot + work.v1 > 0 || talkActive() || backgroundJobsRunning() > 0 || nightGpuBusy()) return 'wait';
  if (!p) return 'free';
  // Two provider rows can point at the same server: a workflow may use the model through the other one.
  const rows = (db.prepare('SELECT id, base_url FROM providers').all() as { id: string; base_url: string | null }[]).filter((r) => r.id === split.providerId || (!!p.baseUrl && !!r.base_url && originOf(r.base_url) === originOf(p.baseUrl)));
  if (rows.some((r) => liveRunsUsing(r.id, model).length)) return 'wait';
  // Whoever has, or waits for, the GPU turn with this model.
  const turns = [`chat:${modelId}`, `checker:${modelId}`];
  if (turns.some((t) => hostHolding(p.hostKey)?.model === t || hostWaitingFor(p.hostKey, t))) return 'wait';
  // A call right now, or someone else's a moment ago (an agent between two steps).
  const use = p.baseUrl ? modelUse(p.baseUrl, model) : undefined;
  if (use && (use.inflight > 0 || (use.lastAt > since && Date.now() - use.lastAt < TALK_END_MS))) return 'wait';
  return 'free';
}
