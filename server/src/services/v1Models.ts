import { createHash } from 'node:crypto';
import { externRecall } from './externMemory.js';
import { usageRef } from './usageLog.js';
import { apiKeepAlive } from './t3sync.js';
import type { ModelInfo } from '@hivemind/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/index.js';
import { withHostLock, type ResolvedProvider } from '../engine/run.js';
import { StuckTail } from '../providers/loopGuard.js';
import { limitsFromInfo, memoryFor, nextMemory } from '../agent/memorySize.js';
import type { ChatMessage, ChatRequest, ToolCall, ToolDef } from '../providers/types.js';
import { DESK_NUM_CTX, isDeskModel, localName } from '../providers/ollama.js';
import { isOllamaDecisionModel } from '../providers/decisions.js';
import { allowedFor } from './access.js';
import { apiError } from './openaiCompat.js';
import { noteCall, othersWriting, startLiveCall } from './activity.js';
import { outsidePlace, outsideTurn, TEXT_TURN } from './outsideLine.js';
import { callCost } from './pricing.js';
import { runLimits } from './runLimits.js';
import { newId } from '../crypto.js';
import { lastErrorId, logError, solveErrors } from '../errors.js';
import { clientName, endExtern, keepsExtern, sessionOf, startExtern, type ExternMessage } from './externChats.js';
import { takeKeysOut, takeKeysOutDeep } from './vault.js';
import type { User } from '../api/auth.js';
import type { LiveSpeech } from './liveSpeech.js';

/**
 * /v1 for coding agents (T3 Code / OpenCode, Continue, any OpenAI client): besides the canvases, the provider models
 * a person may use are "models" too ("colibri/qwen36-35b", "ollama/gemma4:e2b"), called directly with everything an
 * agent sends: several system messages, tools and tool results. Same rules as a run: access profiles, the run time
 * limit, the shared GPU queue, and usage in the stats.
 */

/** Context size API calls get on Ollama (its own default of 4096 is far too small for an agent's ~12k first request). */
export const API_NUM_CTX = 32768;
/** R354: the most a call gets by itself when it does not fit, if the model can take it. */
const API_MAX_CTX = 131072;
/** R354: room kept for the answer; programs often send a far higher max_tokens than they use. */
const ANSWER_ROOM = 8192;
/** R354: how often a call that got stuck in a loop is tried in all. */
const LOOP_TRIES = 3;
const TOO_LONG = /longer than the context length/i;

/** "colibri/qwen36-35b" → provider and model (the model may have slashes of its own: "ollama/hf.co/x/y:Q4"). */
export function splitModelId(id: string): { providerId: string; model: string } | undefined {
  const i = id.indexOf('/');
  if (i <= 0 || i === id.length - 1) return undefined;
  return { providerId: id.slice(0, i), model: id.slice(i + 1) };
}

type Part = { type?: string; text?: string; image_url?: { url?: string } | string };
type RawMessage = {
  role?: string;
  content?: string | Part[] | null;
  tool_calls?: { id?: string; type?: string; function?: { name?: string; arguments?: string | Record<string, unknown> }; extra_content?: Record<string, unknown> }[];
  tool_call_id?: string;
  name?: string;
};

const textOf = (c: RawMessage['content']) =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && (p.type === 'text' || p.type === undefined) && typeof p.text === 'string').map((p) => p.text).join('\n') : '';

function imagesOf(c: RawMessage['content']): { data: Buffer; ext: string }[] {
  if (!Array.isArray(c)) return [];
  const out: { data: Buffer; ext: string }[] = [];
  for (const p of c) {
    if (p?.type !== 'image_url') continue;
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
    const m = url?.match(/^data:image\/(png|jpe?g|webp|gif);base64,(.+)$/i);
    if (m) out.push({ ext: m[1].toLowerCase().replace('jpeg', 'jpg'), data: Buffer.from(m[2], 'base64') });
  }
  return out;
}

/**
 * The agent's messages as HiveMind's: every system (and "developer") message joined into one at the start (some chat
 * templates refuse a second one), tool calls and tool results kept, pictures as images.
 */
export function toChatMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('"messages" must be a non-empty array');
  const system: string[] = [];
  const rest: ChatMessage[] = [];
  const names = new Map<string, string>();
  for (const m of raw as RawMessage[]) {
    const role = m?.role;
    if (role === 'system' || role === 'developer') {
      const t = textOf(m.content).trim();
      if (t) system.push(t);
    } else if (role === 'user') {
      const images = imagesOf(m.content);
      rest.push({ role: 'user', content: textOf(m.content), ...(images.length && { images }) });
    } else if (role === 'assistant') {
      const calls: ToolCall[] = (m.tool_calls ?? []).map((c, i) => {
        const id = c.id || `call_${i}_${newId().slice(0, 8)}`;
        const name = c.function?.name ?? '';
        names.set(id, name);
        const args = c.function?.arguments;
        return { id, name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}), ...(c.extra_content && typeof c.extra_content === 'object' && { extra: c.extra_content }) };
      });
      rest.push({ role: 'assistant', content: textOf(m.content), ...(calls.length && { toolCalls: calls }) });
    } else if (role === 'tool') {
      const id = m.tool_call_id ?? '';
      rest.push({ role: 'tool', content: textOf(m.content), toolCallId: id, toolName: m.name ?? names.get(id) });
    } else throw new Error(`Unknown message role "${String(role)}"`);
  }
  return system.length ? [{ role: 'system', content: system.join('\n\n') }, ...rest] : rest;
}

/** Tools from the request, checked for the shape providers need. */
export function toolsOf(raw: unknown): ToolDef[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error('"tools" must be an array');
  return raw.map((t, i) => {
    const f = (t as { function?: { name?: unknown; description?: unknown; parameters?: unknown } })?.function;
    if (!f || typeof f.name !== 'string' || !f.name) throw new Error(`tools[${i}] needs function.name`);
    const parameters = f.parameters && typeof f.parameters === 'object' ? (f.parameters as Record<string, unknown>) : undefined;
    return { type: 'function' as const, function: { name: f.name, ...(typeof f.description === 'string' && { description: f.description }), ...(parameters && { parameters }) } };
  });
}

/** Rough token count (4 characters a token) of what is sent, tools included, to refuse a request that can't fit. */
export const roughTokens = (messages: ChatMessage[], tools?: ToolDef[]) =>
  Math.ceil((messages.reduce((n, m) => n + m.content.length + JSON.stringify(m.toolCalls ?? '').length, 0) + JSON.stringify(tools ?? '').length) / 4);

/**
 * Whether a thinking model thinks first, from the request: `think` (true / false / "high", Ollama's own field) or
 * OpenAI's `reasoning_effort` ("none" / "minimal" = answer straight away, "high" = think harder, else think).
 * Not given: the model's own default. HiveBot's talking mode sends think: false, so a spoken answer starts at once.
 */
export function thinkOf(body: Record<string, unknown>): boolean | 'high' | undefined {
  const t = body.think;
  if (t === true || t === false || t === 'high') return t;
  const e = body.reasoning_effort;
  if (typeof e !== 'string') return undefined;
  if (e === 'none' || e === 'minimal') return false;
  return e === 'high' ? 'high' : true;
}

/**
 * Best-effort "uncensored / unfiltered" flag from a model's name (providers don't report it): the well-known
 * uncensored lineages and the tags people put in a model name. Used only as a label/filter in the picker.
 */
export const isUncensored = (...names: (string | undefined)[]): boolean =>
  /uncensored|abliterated|unfiltered|\bdolphin\b|\bnsfw\b|wizard-?vicuna|\bllama2?-?uncensored\b/i.test(names.filter(Boolean).join(' '));

/** Whether a model can use tools: what the provider says, else by kind (cloud APIs and colibri can). */
export function toolSupport(m: ModelInfo, kind: string, preset: string): boolean {
  if (m.tools !== undefined) return m.tools;
  return kind === 'openai' || kind === 'anthropic' || preset === 'colibri';
}

/** The provider models listed in /v1/models (chat models only: no image, decision or ComfyUI models). */
export interface ApiModel {
  id: string;
  name: string;
  provider: string;
  contextLength?: number;
  tools: boolean;
}

export function isApiModel(m: ModelInfo, kind: string) {
  return !m.kind && kind !== 'comfyui' && kind !== 'decision' && !(kind === 'ollama' && isOllamaDecisionModel(m.model));
}

/** R354: this try was stopped because the model only repeated itself. */
class LoopError extends Error {}

let externLogged = false;
/** Keeping the chat never breaks an answer: a problem is logged once. */
function externSafe<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (err) {
    if (!externLogged) logError({ source: 'server', message: `An outside program's chat could not be kept: ${(err as Error).message}` });
    externLogged = true;
    return undefined;
  }
}

/** The External tab: this call as a chat (services/externChats.ts); the row its answer goes in, or undefined when it is not kept. */
function externStart(req: FastifyRequest, user: User, model: string, sent: ChatMessage[]): { chatId: string; answerId: number; resume?: string } | undefined {
  return externSafe(() => {
    if (!keepsExtern(user)) return undefined;
    const header = (name: string) => {
      const v = req.headers[name];
      return typeof v === 'string' ? v : undefined;
    };
    const messages = sent.map((m): ExternMessage => ({ role: m.role, text: m.content, ...(m.toolCalls && { tools: m.toolCalls.map((t) => ({ name: t.name, arguments: t.arguments })) }) }));
    const row = startExtern(user.id, { client: clientName(header('x-hivemind-client'), req.headers['user-agent']), session: sessionOf(header('x-hivemind-session'), messages), messages, model });
    usageRef(row.chatId);
    return row;
  });
}

/**
 * R355: what a problem of this call belongs to (the last one), and every earlier one a good answer solves. With a session
 * that is the chat. Without one, chats are told apart by the first question only, and a script may ask that about a hundred
 * pictures: then it is the whole conversation up to each message.
 */
function problemRefs(chatId: string, session: unknown, messages: ChatMessage[]): string[] {
  if (typeof session === 'string' && session.trim()) return [chatId];
  const hash = createHash('sha256');
  return messages.map((m) => {
    hash.update(JSON.stringify([m.role, m.content, m.toolCalls?.map((t) => [t.name, t.arguments]), m.images?.length]));
    for (const i of m.images ?? []) hash.update(createHash('sha256').update(i.data).digest());
    return `${chatId}:${hash.copy().digest('hex')}`;
  });
}

/** Calls one provider model for /v1/chat/completions and answers in OpenAI's format (streamed or not). */
export async function callApiModel(
  req: FastifyRequest,
  reply: FastifyReply,
  o: {
    user: User;
    id: string;
    providerId: string;
    model: string;
    provider: ResolvedProvider;
    freeGpu: (host: string, providerId?: string, need?: { model?: string; bytes?: number }) => Promise<unknown>;
    body: Record<string, unknown>;
    /** GPU priority (1 = first … 200): T3 Code and other coding agents share the same queue as runs. */
    priority?: number;
    /** V2: hivemind_speak: the streamed text is also spoken, sentence by sentence. */
    speech?: LiveSpeech;
  },
) {
  const { user, id, providerId, model, provider: p, body } = o;
  const errorsBefore = lastErrorId();
  noteCall(req, { model: id });
  if (!allowedFor(user).model(providerId, model)) return reply.code(403).send(apiError(`You may not use ${model} (Settings → Access)`, 'permission_error', 'model_not_allowed'));
  let messages: ChatMessage[];
  let tools: ToolDef[] | undefined;
  try {
    messages = toChatMessages(body.messages);
    tools = toolsOf(body.tools);
  } catch (err) {
    return reply.code(400).send(apiError((err as Error).message));
  }
  const info = await p.modelInfo(model).catch(() => undefined);
  const ollama = p.local && p.adapter.pull !== undefined;
  let numCtx = ollama ? (isDeskModel(localName(model)) ? DESK_NUM_CTX : API_NUM_CTX) : undefined;
  const need = roughTokens(messages, tools);
  const maxTokens = Number(body.max_completion_tokens ?? body.max_tokens);
  // R354: the biggest size this model can get here (Ollama's model list does not say it, /api/show does).
  const ctxCap = async () => {
    if (numCtx === DESK_NUM_CTX) return numCtx;
    const max = info?.contextLength ?? limitsFromInfo(await p.adapter.modelInfo?.(model).catch(() => undefined))?.max;
    return Math.min(max ?? API_NUM_CTX, API_MAX_CTX);
  };
  if (numCtx === API_NUM_CTX) {
    // Many models count every digit as a token of its own: code full of numbers is far more than 4 characters a token.
    const digits = messages.reduce((n, m) => n + ((m.content + JSON.stringify(m.toolCalls ?? '')).match(/\d/g)?.length ?? 0), 0);
    const room = (need + digits * 0.75 + Math.min(maxTokens > 0 ? maxTokens : ANSWER_ROOM, ANSWER_ROOM)) / 0.95;
    // Normal calls keep the one size: another one makes Ollama load the model again.
    if (room > numCtx) numCtx = Math.max(numCtx, memoryFor(room, await ctxCap()));
  }
  const limit = numCtx ?? info?.contextLength;
  if (limit && need > limit)
    return reply
      .code(400)
      .send(apiError(`This request is about ${need} tokens and ${model} takes ${limit} here. Send less, or use a model with a bigger context.`, 'invalid_request_error', 'context_length_exceeded'));
  const chatReq: ChatRequest = {
    model,
    messages,
    ...(typeof body.temperature === 'number' && { temperature: body.temperature }),
    ...(typeof body.top_p === 'number' && { topP: body.top_p }),
    ...(Number.isFinite(maxTokens) && maxTokens > 0 && { maxTokens: Math.round(maxTokens) }),
    ...((typeof body.stop === 'string' || Array.isArray(body.stop)) && { stop: body.stop as string | string[] }),
    ...(tools?.length && { tools, ...(body.tool_choice !== undefined && { toolChoice: body.tool_choice }) }),
    ...(numCtx && { numCtx }),
    ...(thinkOf(body) !== undefined && { think: thinkOf(body) }),
    // How long it stays loaded afterwards: Settings → T3 Code (default 30 minutes; "0" unloads right away).
    ...(p.local && { keepAlive: apiKeepAlive(user.id) }),
  };
  const limits = runLimits();
  const seconds = Math.max(limits.maxSeconds, p.callSeconds ?? 0);
  const runId = `api-${newId()}`;
  const stream = body.stream === true;
  const created = Math.floor(Date.now() / 1000);
  const base = { id: `chatcmpl-${runId}`, object: stream ? 'chat.completion.chunk' : 'chat.completion', created, model: id };

  const stop = new AbortController();
  let finished = false;
  reply.raw.on('close', () => {
    if (!finished) stop.abort();
  });
  // R337: the clock runs only while nothing comes in (it ran from the start, and cut off long code that was still being
  // written). Waiting for another call on the GPU does not count. shortcut: a model that never ends stops after two hours.
  let timer: NodeJS.Timeout | undefined;
  let ceiling: NodeJS.Timeout | undefined;
  const alive = () => {
    clearTimeout(timer);
    // R342: the engine lines calls up: silence while another call is being written is waiting, not hanging.
    timer = setTimeout(() => (othersWriting(now.id) ? alive() : stop.abort()), seconds * 1000);
  };
  const clocksOff = () => {
    clearTimeout(timer);
    clearTimeout(ceiling);
  };

  let send: ((data: unknown) => void) | undefined;
  let ping: NodeJS.Timeout | undefined;
  let note = ': waiting for GPU';
  if (stream) {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    send = (data) => reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    // Waiting for the GPU or a big model loading can take minutes: comments keep clients from timing out.
    ping = setInterval(() => reply.raw.write(`${note}\n\n`), 10_000);
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  }

  const now = startLiveCall(req, id, tools?.length ?? 0);
  const extern = externStart(req, user, id, messages);
  const externId = extern?.answerId;
  const refs = extern ? problemRefs(extern.chatId, req.headers['x-hivemind-session'], messages) : [];
  if (req.headers['x-hivemind-memory'] === '1' && user.tokenId && !user.scope) {
    const question = messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
    const earlier = await externRecall(user.id, question).catch(() => undefined);
    if (earlier && (!limit || need + roughTokens([{ role: 'system', content: earlier }], undefined) < limit * 0.75)) chatReq.messages = [{ role: 'system', content: earlier }, ...chatReq.messages];
  }
  let unloaded = false;
  now.set({
    promptTokens: need,
    externId,
    stop: () => {
      unloaded = true;
      stop.abort();
    },
  });
  let startedAt = Date.now();
  let firstAt = 0;
  let content = '';
  let reasoning = '';
  const calls: { id: string; name: string; arguments: string; extra?: Record<string, unknown> }[] = [];
  let usage = { prompt_tokens: 0, completion_tokens: 0 };
  let stopped: 'length' | undefined;
  /** The model said it was done; a connection that broke off does not. */
  let complete = false;
  let tooLong: string | undefined;
  // R339: a model that writes the same piece over and over never ends by itself (the chats had this check, this did not).
  let stuckText = new StuckTail();
  let stuckThought = new StuckTail();
  let genMs: number | undefined;
  let speed: number | undefined;
  const externEnd = (status: 'done' | 'stopped' | 'failed', why?: string) => {
    if (externId === undefined) return;
    externSafe(() => {
      const made = calls.filter(Boolean).map((c) => ({ name: c.name, arguments: c.arguments }));
      takeKeysOutDeep(made, { save: false });
      const text = takeKeysOut([content, why].filter(Boolean).join('\n\n'), { save: false }).text;
      endExtern(externId, { text, tools: made, tokens: usage.completion_tokens || undefined, tokensPerSec: speed, ms: Date.now() - startedAt, status });
    });
  };
  const asked = chatReq.messages;
  /** The model goes on behind what is in the answer already. */
  const goOnBehind = () => {
    chatReq.messages = content ? [...asked, { role: 'assistant', content }] : asked;
    chatReq.think = false;
  };
  // R354: how much of the answer the program has. Text cannot be taken back, so a part that repeats waits until it is clear
  // that it is no loop (and white space at the end: Ollama cuts that off when the model goes on behind it).
  let sent = 0;
  const sure = (text: string, held: number) => text.slice(0, text.length - held).replace(/[\uD800-\uDBFF]$/, '');
  const release = (all = false) => {
    const ready = all || !ollama ? content : sure(content, stuckText.held).trimEnd();
    const text = ready.slice(sent);
    if (!text) return;
    sent = ready.length;
    o.speech?.push(text);
    send?.({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
  };
  let sentThought = 0;
  const releaseThought = (all = false) => {
    const text = (all || !ollama ? reasoning : sure(reasoning, stuckThought.held)).slice(sentThought);
    if (!text) return;
    sentThought += text.length;
    send?.({ ...base, choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] });
  };
  // R335: the first part was written before HiveMind restarted; the model goes on behind it.
  if (extern?.resume && ollama && !tools?.length && !body.response_format) {
    content = extern.resume;
    now.write(content);
    send?.({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] });
    sent = content.length;
    goOnBehind();
  }
  let looped: string | undefined;
  let tail = stuckText;
  /** What went wrong on the way and was solved by a new try: a notice, not a problem. */
  const saved: string[] = [];
  let toolSent = false;
  let attempt = new AbortController();
  const watch = (on: StuckTail, text: string | undefined) => {
    if (!text) return;
    tail = on;
    if (!on.push(text)) return;
    attempt.abort();
    throw new LoopError();
  };
  /** R354: ready for a new try after a loop, or false when the program already has what cannot be taken back. */
  const startAgain = (tries: number): boolean => {
    // What was written up to the loop, its piece once; a word that was cut in two is made whole again.
    let cut = content.length - stuckText.held;
    const word = /[\p{L}\p{N}_]$/u.test(content.slice(0, cut)) ? /^[\p{L}\p{N}_]+/u.exec(content.slice(cut))?.[0].length ?? 0 : 0;
    if (word < stuckText.piece.length) cut += word;
    content = content.slice(0, Math.max(send ? sent : 0, content.slice(0, cut).trimEnd().length));
    if (tail === stuckThought) reasoning = reasoning.slice(0, reasoning.length - stuckThought.held);
    if (!ollama || toolSent || tries >= LOOP_TRIES) return false;
    // With tools or a fixed answer format: from the start, unless the program already has a part of the text.
    if ((tools?.length || body.response_format) && !(send && sent)) content = '';
    now.set({ full: content, text: content.slice(-300) });
    calls.length = 0;
    stuckText = new StuckTail();
    stuckText.push(content.slice(-2000));
    stuckThought = new StuckTail();
    goOnBehind();
    if (maxTokens > 0) chatReq.maxTokens = Math.max(1, Math.round(maxTokens - content.length / 4));
    chatReq.temperature = Math.max(typeof body.temperature === 'number' ? body.temperature : 0, tries === 1 ? 0.7 : 1);
    chatReq.breakLoop = true;
    return true;
  };
  const work = async () => {
    startedAt = Date.now();
    ceiling = setTimeout(() => stop.abort(), Math.max(2 * 3600, seconds) * 1000);
    note = ': working';
    now.set({ state: 'reading the prompt' });
    const t0 = Date.now();
    for (let tries = 1; ; ) {
      try {
        attempt = new AbortController();
        alive();
        await writeAnswer();
        release(true);
        releaseThought(true);
        break;
      } catch (err) {
        if (stop.signal.aborted) throw err;
        const message = (err as Error).message;
        // R354: Ollama stops a loop of one token by itself.
        if (err instanceof LoopError || /token repeat limit/i.test(message)) {
          const what = `${model} got stuck writing "${tail.piece.trim().replace(/\s+/g, ' ').slice(0, 60) || 'blank space'}" over and over`;
          if (!startAgain(tries)) {
            looped = `${what}, so it was stopped${tries > 1 ? ` (tried ${tries} times)` : ''}. Ask again, or split the question into smaller parts`;
            throw new Error(looped);
          }
          tries++;
          if (tries === 2) saved.push(what);
        } else if (ollama && numCtx && TOO_LONG.test(message)) {
          const next = nextMemory(numCtx, await ctxCap());
          if (next <= numCtx) {
            tooLong = `This request is too long for ${model}: it takes ${numCtx} tokens here. Send less, or use a model with a bigger context`;
            throw new Error(tooLong);
          }
          saved.push(`the request did not fit in ${numCtx} tokens, so ${model} got ${next}`);
          chatReq.numCtx = numCtx = next;
        } else {
          release(true);
          releaseThought(true);
          throw err;
        }
      }
    }
    if (saved.length) logError({ source: 'run', level: 'notice', message: `/v1 ${id}: ${saved.join('; ')}. HiveMind tried again by itself and it went on`, userId: user.id });
    // What the log shows for this call.
    const secs = genMs ? genMs / 1000 : firstAt ? (Date.now() - firstAt) / 1000 : 0;
    if (secs > 0 && usage.completion_tokens) speed = Math.round((usage.completion_tokens / secs) * 10) / 10;
    noteCall(req, {
      promptTokens: usage.prompt_tokens || undefined,
      completionTokens: usage.completion_tokens || undefined,
      ...(speed && { tokensPerSec: speed }),
      ...(firstAt && { firstTokenMs: firstAt - t0 }),
      ...(calls.length && { toolCalls: calls.filter(Boolean).map((x) => x.name) }),
    });
  };
  const writeAnswer = async () => {
    const stuckArgs = new StuckTail();
    for await (const c of p.adapter.stream(chatReq, AbortSignal.any([stop.signal, attempt.signal]))) {
      alive();
      if (c.type === 'loading') {
        note = ': loading model';
        now.set({ state: 'loading the model' });
      } else if (c.type === 'warm') now.set({ state: 'reading the prompt' });
      else if (c.type === 'token') {
        note = ': working';
        if (!firstAt) firstAt = Date.now();
        now.write(c.text);
        now.set({ tokensPerSec: Math.round((now.set({}).tokens / Math.max(0.2, (Date.now() - firstAt) / 1000)) * 10) / 10 });
        content += c.text;
        watch(stuckText, c.text);
        releaseThought(true);
        release();
      } else if (c.type === 'thinking') {
        if (!firstAt) firstAt = Date.now();
        now.write(c.text, true);
        reasoning += c.text;
        watch(stuckThought, c.text);
        releaseThought();
      } else if (c.type === 'tool_call') {
        const call = (calls[c.index] ??= { id: c.id ?? `call_${c.index}_${newId().slice(0, 8)}`, name: '', arguments: '' });
        if (c.id) call.id = c.id;
        if (c.name) call.name += c.name;
        if (c.arguments) call.arguments += c.arguments;
        if (c.extra) call.extra = { ...call.extra, ...c.extra };
        watch(stuckArgs, c.arguments);
        // The text before a tool call is complete.
        releaseThought(true);
        release(true);
        toolSent = !!send;
        if (!firstAt) firstAt = Date.now();
        now.set({ state: 'calling a tool', toolCalls: calls.filter(Boolean).map((x) => x.name).filter(Boolean) });
        send?.({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: c.index,
                    ...(c.id && { id: call.id, type: 'function' }),
                    function: { ...(c.name && { name: c.name }), ...(c.arguments !== undefined && { arguments: c.arguments }) },
                    ...(c.extra && { extra_content: c.extra }),
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      } else if (c.type === 'done') {
        usage = { prompt_tokens: c.inputTokens ?? 0, completion_tokens: c.outputTokens ?? 0 };
        stopped = c.stopped;
        complete = !c.stopped;
        genMs = c.genMs;
      }
    }
  };

  // R353: outside programs wait in one line for this server's own hardware; the program and the External chat read where
  // they stand. The robot's talk does not stand in it.
  let told = '';
  const tell = () => {
    const at = outsidePlace(runId);
    if (!at || at.text === told) return;
    told = at.text;
    note = `: ${told}`;
    now.set({ state: told });
    send?.({ ...base, choices: [{ index: 0, delta: {}, finish_reason: null }], hivemind: { queue: at } });
  };
  const run = async () => {
    if (p.local && p.exclusive !== false) {
      now.set({ state: 'waiting for the GPU' });
      note = ': waiting for GPU';
      await withHostLock(
        p.hostKey,
        async () => {
          await o.freeGpu(p.hostKey, providerId, { model, bytes: info?.sizeBytes }).catch(() => {});
          await work();
        },
        { signal: stop.signal, label: `API: ${model}`, priority: o.priority },
      );
    } else await work();
  };

  try {
    if (p.local && !user.scope?.robot) {
      const client = req.headers['x-hivemind-client'];
      const turn = outsideTurn(runId, `${clientName(typeof client === 'string' ? client : undefined, req.headers['user-agent'])} (${model})`, run, { priority: o.priority ?? TEXT_TURN, signal: stop.signal });
      tell();
      const watchLine = setInterval(tell, 2000);
      await turn.finally(() => clearInterval(watchLine));
    } else await run();
  } catch (err) {
    finished = true;
    now.finish();
    clocksOff();
    if (ping) clearInterval(ping);
    // R342: the asking program hung up, or the user pressed Unload: that is their choice, not a problem.
    const gone = reply.raw.destroyed && !looped;
    const why = looped ?? (unloaded ? `${model} was stopped by Unload` : undefined) ?? (stop.signal.aborted && !reply.raw.destroyed ? `${model} was stopped: nothing came in for ${seconds} seconds` : (err as Error).message);
    // R354: too long for the model is the asking program's mistake: a notice.
    if (!gone && !unloaded) logError({ source: 'run', ...(tooLong && { level: 'notice' as const }), message: `/v1 ${id}: ${why}`, userId: user.id, ref: refs.at(-1) });
    const answer = tooLong ? apiError(why, 'invalid_request_error', 'context_length_exceeded') : apiError(why, 'server_error', 'model_failed');
    if (reply.raw.destroyed) externEnd('stopped');
    else externEnd('failed', why);
    if (send) {
      o.speech?.stop();
      send(answer);
      reply.raw.end();
      return;
    }
    return reply.code(tooLong ? 400 : 502).send(answer);
  }
  finished = true;
  now.finish();
  clocksOff();
  if (ping) clearInterval(ping);
  const toolCalls = calls.filter(Boolean);
  const finish = toolCalls.length ? 'tool_calls' : stopped === 'length' ? 'length' : 'stop';
  noteCall(req, { finish });
  externEnd(stop.signal.aborted ? 'stopped' : 'done');
  if (complete && !stop.signal.aborted && (content.trim() || toolCalls.length)) solveErrors(refs, errorsBefore);
  try {
    const cost = callCost(info, model, usage.prompt_tokens, usage.completion_tokens);
    db.prepare('INSERT INTO run_usage (run_id, owner_id, node_id, node_type, provider_id, model, input_tokens, output_tokens, cost, gen_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      runId,
      user.id,
      'v1',
      'api',
      providerId,
      model,
      usage.prompt_tokens,
      usage.completion_tokens,
      cost ?? null,
      genMs ?? null,
    );
  } catch {}
  const u = { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens };
  if (send) {
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    if ((body.stream_options as { include_usage?: boolean } | undefined)?.include_usage) send({ ...base, choices: [], usage: u });
    // The text is all sent; the last sentences' audio follows, then the stream ends.
    await o.speech?.end();
    reply.raw.write('data: [DONE]\n\n');
    reply.raw.end();
    return;
  }
  return {
    ...base,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: content || (toolCalls.length ? null : ''),
          ...(reasoning && { reasoning_content: reasoning }),
          ...(toolCalls.length && {
            tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' }, ...(c.extra && { extra_content: c.extra }) })),
          }),
        },
        finish_reason: finish,
      },
    ],
    usage: u,
  };
}
