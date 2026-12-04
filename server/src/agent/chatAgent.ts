// The chat agent: one turn of a HiveMind chat (see `@hivemind/shared` chat.ts). The Chat page and the chat API
// call only chatAgentTurn; it streams ChatEvents for a single user message.
//
// Everything that touches the outside world (the model settings, the provider stream, talk&build) is reached
// through an injectable `ChatAgentDeps`, so tests run offline with fakes and the real wiring lives in
// chatAgentDeps.ts. The LoopGuard is injected the same way: a parallel lane owns providers/loopGuard.ts, so we
// code against its interface and default to `new LoopGuard()`.
import { randomUUID } from 'node:crypto';
import type { Chat, ChatArtifact, ChatAttachment, ChatEvent, ChatLevel, ChatModelSettings, ChatTurnMessage } from '@hivemind/shared';
import { LoopGuard, type LoopVerdict } from '../providers/loopGuard.js';
import type { ChatMessage, ChatRequest, StreamChunk } from '../providers/types.js';

export interface ChatTurnInput {
  ownerId: string;
  chat: Chat;
  /** Earlier messages (a 'summary' message stands for compacted older turns). */
  history: ChatTurnMessage[];
  message: ChatTurnMessage;
  attachments: ChatAttachment[];
  signal: AbortSignal;
}

/** The slice of LoopGuard the agent uses; a parallel lane implements the real class. */
export interface LoopChecker {
  push(text: string): LoopVerdict;
  tool(name: string, args: unknown): LoopVerdict;
}

/** What one talk&build request produced, for the agent to turn into workflow/artifact/verify events. */
export interface WorkflowDesign {
  /** The id of the built workflow (canvas). */
  id: string;
  name: string;
  /** A short natural-language reply shown as the assistant's answer. */
  reply: string;
  /** The built graph (CanvasGraph) when there is one; absent when the agent only asked questions. */
  graph?: unknown;
  /** Verification: did the built workflow pass the checks. */
  ok: boolean;
  note: string;
  /** A run started for it, when the build also ran the workflow. */
  runId?: string;
}

/** Everything the agent reaches the outside world through. Inject fakes in tests; see defaultChatDeps(). */
export interface ChatAgentDeps {
  /** Settings → Chat for this owner (model per level, locked/unlocked). */
  settings(ownerId: string): ChatModelSettings | Promise<ChatModelSettings>;
  /** Stream a model ("providerId/model") for a chat request, reusing the provider streaming path. */
  stream(ownerId: string, modelId: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
  /** Extra context text for one attachment (a skill's text, a project's notes, a memory, …). Optional. */
  attachmentText?(ownerId: string, att: ChatAttachment): string | Promise<string>;
  /** Talk&build: design (and optionally run) a workflow for the request. Optional — absent = no build. */
  designWorkflow?(o: { ownerId: string; modelId: string; message: string; signal: AbortSignal }): Promise<WorkflowDesign>;
  /** The loop guard to use for a turn; defaults to `new LoopGuard()`. */
  loopGuard?(): LoopChecker;
  /** Difficulty heuristic (length/keywords); swappable. Defaults to difficultyOf. */
  difficulty?(text: string): { level: ChatLevel; reason: string };
}

// ---- Difficulty heuristic (swappable) --------------------------------------------------------------

const HARD = /\b(prove|proof|deriv\w*|theorem|architect\w*|design|optimi[sz]\w*|refactor|debug\w*|algorithm|concurren\w*|security|vulnerab\w*|migrat\w*|benchmark|analy[sz]\w*|trade-?offs?|step[- ]by[- ]step|race condition|deadlock|regex|generics|distributed|scalab\w*)\b/i;
const EASY = /\b(hi|hey|hello|yo|thanks|thank you|thx|ok|okay|yes|no|nope|sure|cool|who are you|how are you|good morning|good night)\b/i;

/** How hard the question is, from its length and a few keywords. Kept deliberately simple and swappable. */
export function difficultyOf(text: string): { level: ChatLevel; reason: string } {
  const t = (text ?? '').trim();
  const len = t.length;
  if (HARD.test(t)) return { level: 'hard', reason: 'the question mentions a hard/technical task' };
  if (len > 600) return { level: 'hard', reason: `a long question (${len} chars)` };
  if (len <= 24 || (EASY.test(t) && len < 60)) return { level: 'easy', reason: 'a short, simple message' };
  return { level: 'normal', reason: 'an ordinary question' };
}

// ---- Build intent ----------------------------------------------------------------------------------

const BUILD = /\b(build|make|create|set ?up|put together|generate)\b[^.?!]*\b(workflow|canvas|pipeline|automation|flow|agent|bot)\b/i;

/** Whether the message asks the agent to build/run something (talk&build), not just answer. */
export function wantsBuild(text: string): boolean {
  return BUILD.test(text ?? '');
}

// ---- Model selection -------------------------------------------------------------------------------

/** Pick a model by difficulty level and the chat's lock. A `model` attachment pins the model instead. */
export function pickModel(
  settings: ChatModelSettings,
  chat: Chat,
  attachments: ChatAttachment[],
  text: string,
  difficulty: (t: string) => { level: ChatLevel; reason: string },
): { model: string; level: ChatLevel; reason: string } {
  const { level, reason } = difficulty(text);
  const pinned = attachments.find((a) => a.kind === 'model');
  if (pinned?.id) return { model: pinned.id, level, reason: `pinned model "${pinned.name}" (${reason})` };
  const lock = chat.lock === 'unlocked' ? 'unlocked' : 'locked';
  const model = settings[lock][level];
  return { model, level, reason: `${reason} → ${lock} ${level} model` };
}

// ---- Context building ------------------------------------------------------------------------------

const SYSTEM_BASE =
  'You are HiveMind\'s chat assistant. Answer clearly and concisely. You run inside the user\'s self-hosted HiveMind. ' +
  'When the user attaches skills, projects, memories, files or workflows with "/", use them as context for your answer.';

/** Turns the attachments into a block of context text appended to the system prompt. */
async function attachmentContext(ownerId: string, attachments: ChatAttachment[], deps: ChatAgentDeps): Promise<string> {
  const lines: string[] = [];
  for (const att of attachments) {
    if (att.kind === 'model') continue; // handled by model selection, not context
    let body = '';
    if (deps.attachmentText) {
      try {
        body = (await deps.attachmentText(ownerId, att)) ?? '';
      } catch {
        body = '';
      }
    }
    lines.push(`- [${att.kind}] ${att.name}${body ? `:\n${body}` : ''}`);
  }
  if (!lines.length) return '';
  return `Attached to this chat (use these):\n${lines.join('\n')}`;
}

/** The messages sent to the model: system (+ attachments), the history, then the new message. */
async function buildMessages(input: ChatTurnInput, deps: ChatAgentDeps): Promise<ChatMessage[]> {
  const context = await attachmentContext(input.ownerId, input.attachments, deps);
  const lockNote = input.chat.lock === 'unlocked' ? '' : '\nThis is a locked chat: keep to safe content and normal data.';
  const system = `${SYSTEM_BASE}${lockNote}${context ? `\n\n${context}` : ''}`;
  const messages: ChatMessage[] = [{ role: 'system', content: system }];
  for (const m of input.history) {
    if (m.role === 'summary') messages.push({ role: 'system', content: `Summary of earlier conversation:\n${m.text}` });
    else if (m.role === 'user' || m.role === 'assistant') messages.push({ role: m.role, content: m.text });
  }
  messages.push({ role: 'user', content: input.message.text });
  return messages;
}

// ---- The turn --------------------------------------------------------------------------------------

function assistantMessage(text: string, model: string, level: ChatLevel, extra: Partial<NonNullable<ChatTurnMessage['meta']>> = {}): ChatTurnMessage {
  return {
    id: randomUUID(),
    role: 'assistant',
    text,
    createdAt: new Date().toISOString(),
    meta: { model, level, ...extra },
  };
}

/**
 * One streaming chat turn. Yields, in order: a `model` event (which model was picked and why), then either a
 * talk&build sequence (tool/workflow/artifact/verify) or a streamed answer (token/thinking), guarded against
 * loops; it ends with a single `done` carrying the assistant message, or an `error`.
 */
export async function* chatAgentTurn(input: ChatTurnInput, deps: ChatAgentDeps): AsyncGenerator<ChatEvent> {
  const text = input.message.text ?? '';
  const difficulty = deps.difficulty ?? difficultyOf;
  try {
    if (input.signal.aborted) {
      yield { type: 'error', message: 'Stopped before starting.' };
      return;
    }

    const settings = await deps.settings(input.ownerId);
    const { model, level, reason } = pickModel(settings, input.chat, input.attachments, text, difficulty);
    yield { type: 'model', model, level, reason };

    // Talk&build: design (and maybe run) a workflow, then verify.
    if (wantsBuild(text) && deps.designWorkflow) {
      yield { type: 'tool', name: 'builder', status: 'start' };
      let design: WorkflowDesign | undefined;
      try {
        design = await deps.designWorkflow({ ownerId: input.ownerId, modelId: model, message: text, signal: input.signal });
      } catch (err) {
        yield { type: 'tool', name: 'builder', status: 'error', detail: (err as Error).message };
      }
      if (design) {
        yield { type: 'tool', name: 'builder', status: 'done' };
        if (design.graph) {
          yield { type: 'workflow', id: design.id, name: design.name, status: design.runId ? 'done' : 'made', ...(design.runId && { runId: design.runId }) };
          const artifact: ChatArtifact = { kind: 'workflow', id: design.id, name: design.name };
          yield { type: 'artifact', artifact };
        }
        if (design.reply) yield { type: 'token', text: design.reply };
        yield { type: 'verify', ok: design.ok, note: design.note };
        yield {
          type: 'done',
          message: assistantMessage(design.reply, model, level, {
            ...(design.graph ? { workflows: [{ id: design.id, name: design.name }] } : {}),
            verified: design.ok,
          }),
        };
        return;
      }
      // No design (build failed): fall through to a normal answer.
    }

    // Normal streamed answer, guarded against loops.
    const guard: LoopChecker = deps.loopGuard ? deps.loopGuard() : new LoopGuard();
    const messages = await buildMessages(input, deps);
    const req: ChatRequest = { model, messages };

    let answer = '';
    let looped = false;
    for await (const chunk of deps.stream(input.ownerId, model, req, input.signal)) {
      if (input.signal.aborted) break;
      if (chunk.type === 'thinking') {
        yield { type: 'thinking', text: chunk.text };
      } else if (chunk.type === 'token') {
        const verdict = guard.push(chunk.text);
        if (verdict.loop) {
          yield { type: 'loop', note: verdict.note ?? 'the answer started repeating itself' };
          looped = true;
          break;
        }
        answer += chunk.text;
        yield { type: 'token', text: chunk.text };
      } else if (chunk.type === 'tool_call') {
        const verdict = guard.tool(chunk.name ?? '', chunk.arguments);
        if (verdict.loop) {
          yield { type: 'loop', note: verdict.note ?? 'the same tool was called over and over' };
          looped = true;
          break;
        }
        yield { type: 'tool', name: chunk.name ?? 'tool', status: 'start' };
      } else if (chunk.type === 'note') {
        yield { type: 'thinking', text: chunk.text };
      }
      // 'loading' / 'warm' / 'done' carry no chat-visible text.
    }

    yield { type: 'done', message: assistantMessage(answer, model, level, looped ? { verified: false } : {}) };
  } catch (err) {
    yield { type: 'error', message: (err as Error).message || 'The chat agent failed.' };
  }
}
