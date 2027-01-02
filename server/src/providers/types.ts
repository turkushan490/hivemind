import type { LoadedModel, ModelInfo, ProviderKind } from '@hivemind/shared';

export type { LoadedModel };

/** A tool the model asked to use (OpenAI's tool_calls): arguments as a JSON string. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Provider data that must come back with the call (Gemini's extra_content.google.thought_signature). */
  extra?: Record<string, unknown>;
}

/** A tool the caller offers (OpenAI's format). */
export interface ToolDef {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Pictures that go with this message (a question with an image attached), for models that can see. */
  images?: { data: Buffer; ext: string }[];
  /** assistant: the tools it asked for. */
  toolCalls?: ToolCall[];
  /** tool: which call this is the result of, and that tool's name. */
  toolCallId?: string;
  toolName?: string;
}

const mime = (ext: string) => `image/${ext.toLowerCase().replace('jpg', 'jpeg')}`;

export const parseArgs = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v };
  } catch {
    return { text: s };
  }
};

/** Ollama's /api/chat: pictures as base64 next to the text; tool calls with their arguments as objects. */
export const ollamaMessages = (messages: ChatMessage[]) =>
  messages.map(({ images, toolCalls, toolCallId, toolName, ...m }) => ({
    ...m,
    ...(images?.length && { images: images.map((i) => i.data.toString('base64')) }),
    ...(toolCalls?.length && { tool_calls: toolCalls.map((c) => ({ function: { name: c.name, arguments: parseArgs(c.arguments) } })) }),
    ...(m.role === 'tool' && toolName && { tool_name: toolName }),
  }));

/** OpenAI-compatible APIs: a message with pictures becomes text + image_url parts (data URLs); tool calls as they are. */
export const openaiMessages = (messages: ChatMessage[]) =>
  messages.map(({ images, toolCalls, toolCallId, toolName, ...m }) => {
    if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: toolCallId ?? '', ...(toolName && { name: toolName }) };
    if (toolCalls?.length)
      return {
        role: m.role,
        content: m.content || null,
        tool_calls: toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments || '{}' }, ...(c.extra && { extra_content: c.extra }) })),
      };
    return images?.length
      ? { role: m.role, content: [{ type: 'text', text: m.content }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${mime(i.ext)};base64,${i.data.toString('base64')}` } }))] }
      : m;
  });

/** Anthropic's Messages API: image blocks before the text; tool_use / tool_result blocks (results go in a user turn). */
export const anthropicMessages = (messages: ChatMessage[]) => {
  const out: { role: string; content: unknown }[] = [];
  for (const { images, toolCalls, toolCallId, ...m } of messages) {
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: toolCallId ?? '', content: m.content };
      const last = out.at(-1);
      // Several results in a row share one user turn.
      if (last?.role === 'user' && Array.isArray(last.content) && (last.content as { type: string }[]).every((b) => b.type === 'tool_result')) (last.content as unknown[]).push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (toolCalls?.length) {
      out.push({ role: 'assistant', content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: parseArgs(c.arguments) }))] });
      continue;
    }
    out.push(
      images?.length
        ? { role: m.role, content: [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: mime(i.ext), data: i.data.toString('base64') } })), { type: 'text', text: m.content }] }
        : { role: m.role, content: m.content },
    );
  }
  return out;
};

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  /** The same seed gives the same answer again (Ollama; the agent test). */
  seed?: number;
  maxTokens?: number;
  /** Ask for a JSON object as the answer, or for JSON in exactly this shape (a JSON schema), where the provider can force it. */
  json?: boolean | Record<string, unknown>;
  /** false: ask a thinking model to answer straight away; true: think first; 'high': think longer and harder. */
  think?: boolean | 'high';
  /** Context size in tokens (Ollama num_ctx); other providers ignore it. */
  numCtx?: number;
  /** Keep the model loaded this long after the call (Ollama keep_alive, e.g. "30m"); others ignore it. */
  keepAlive?: string;
  /** Tools the model may call (/v1 for coding agents), and OpenAI's tool_choice. */
  tools?: ToolDef[];
  toolChoice?: unknown;
  /**
   * R167: the caller can show a tool call while it is typed (`tool_typing` chunks), so an Ollama model may write its
   * calls as text (agent/rawTools.ts). The models in it stay on native tools; a model whose call broke is added.
   */
  rawTools?: Set<string>;
  stop?: string | string[];
  topP?: number;
  /** R354: a new try after a loop: push the model away from what it just wrote (Ollama); others ignore it. */
  breakLoop?: boolean;
  /** Run on the CPU only (Ollama num_gpu 0): it then needs no turn on the GPU (the picture checker while ComfyUI draws). */
  cpu?: boolean;
  /** R111: run on this route of ollama-gpu-router only (a GPU UUID or "cpu"): the X-Ollama-Route header. */
  route?: string;
  /** The caller already holds this GPU's turn (the picture checker taking turns with ComfyUI): no waiting, no freeing. */
  gpuHeld?: boolean;
  /**
   * Never fall back to the CPU, and force EVERY layer onto the GPU (Ollama num_gpu 99): a GPU too full to load the model
   * is an error, not a silent partial-CPU load that crawls (the picture checker — see the ollama adapter).
   */
  gpuOnly?: boolean;
}

export type StreamChunk =
  /** The model must be loaded into memory first. */
  | { type: 'loading' }
  /** The model is already in memory. */
  | { type: 'warm' }
  /** Something worth showing on the block (e.g. "the GPU was full — answered from RAM"). */
  | { type: 'note'; text: string }
  | { type: 'token'; text: string }
  | { type: 'thinking'; text: string }
  /** A tool call, whole or in pieces: the first piece of a call has its id and name, later ones add to its arguments. */
  | { type: 'tool_call'; index: number; id?: string; name?: string; arguments?: string; extra?: Record<string, unknown> }
  /** Raw tool mode: arguments of a call being typed. Only to show; the whole call comes later as `tool_call`. */
  | { type: 'tool_typing'; index: number; id?: undefined; name?: string; arguments?: string; extra?: undefined }
  /** Raw tool mode: what this step wrote so far does not count, the step starts again. */
  | { type: 'tool_retry' }
  /** genMs: pure generation time when the provider reports it (more exact tok/s). stopped: cut off at maxTokens.
   *  budget: the token budget used in the end, when the provider asked again with a bigger one.
   *  readMs: how long it took to read the prompt (inputTokens), when the provider reports it. */
  | { type: 'done'; inputTokens?: number; outputTokens?: number; genMs?: number; loadMs?: number; readMs?: number; stopped?: 'length'; budget?: number };

/** Runtime config of one provider, key already decrypted. */
export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  preset: string;
  baseUrl: string;
  apiKey?: string;
  /** ComfyUI: save pictures in its output folder too (SaveImage); off, they only pass through its temp folder (PreviewImage). */
  keepImages?: boolean;
  /** Ollama: run on the CPU only (num_gpu 0). */
  cpuOnly?: boolean;
  /** Ollama in HiveMind, CPU side: only these models (and the desk models) are offered; unset = all. */
  cpuModels?: string[];
}

export interface ProviderAdapter {
  listModels(): Promise<ModelInfo[]>;
  stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk>;
  /** Local providers only: what is loaded in RAM/VRAM, and unloading it. */
  loaded?(): Promise<LoadedModel[]>;
  unload?(model: string): Promise<void>;
  /** Local providers only: download and delete models. */
  pull?(model: string, signal: AbortSignal): AsyncIterable<PullProgress>;
  remove?(model: string): Promise<void>;
  /** Local only: give the GPU memory back (unload everything this server holds). */
  freeMemory?(): Promise<void>;
  /** Local only: load a model without answering, and keep it loaded keepAlive long (Ollama). */
  /** numCtx: the context size later calls will ask for (Ollama loads the model again when it changes). */
  warm?(model: string, keepAlive: string, numCtx?: number): Promise<void>;
  /** R212: the facts of a model file (Ollama's model_info: maximum context, layers, heads). */
  modelInfo?(model: string): Promise<Record<string, unknown> | undefined>;
  /** Local only: how much GPU memory is free right now (bytes), when the server can tell (ComfyUI). */
  vramFree?(): Promise<number | undefined>;
  /** Local only: is it working on something right now (ComfyUI: a picture in its queue)? */
  busy?(): Promise<boolean>;
  /** Local only: a quick reachability + GPU check for the Machines overview (ComfyUI /system_stats). */
  health?(): Promise<{ reachable: boolean; gpu?: { freeBytes?: number; totalBytes?: number; name?: string } }>;
  /** Decision models (TypeSafe Jev, OpenAI Decisions, Ollama decision models). */
  decide?(req: import('./decisions.js').DecisionRequest, signal?: AbortSignal): Promise<import('./decisions.js').DecisionResult>;
  /** Image models (ComfyUI, OpenAI-compatible image APIs). */
  image?(req: ImageRequest, signal: AbortSignal, onProgress: (note: string) => void): Promise<GeneratedImage[]>;
  /** R69: text embeddings (Ollama /api/embed), always on the CPU so they never take the GPU. */
  embed?(model: string, input: string[], signal?: AbortSignal): Promise<number[][]>;
}

export interface ImageRequest {
  model: string;
  prompt: string;
  negative?: string;
  width: number;
  height: number;
  steps?: number;
  cfg?: number;
  lora?: string;
  loraStrength?: number;
  /** More LoRAs, chained after `lora` in this order (character, style, lighting…). */
  loras?: { name: string; strength?: number }[];
  /** ComfyUI sampler / scheduler names; default per model family. */
  sampler?: string;
  scheduler?: string;
  /** How many pictures in one job (1-8); default 1. */
  batch?: number;
  /** Where a kept copy goes in ComfyUI's output: HiveMind/<folder>/ (the block's folder, else the workflow's name). */
  folder?: string;
}

export interface GeneratedImage {
  data: Buffer;
  /** File extension without the dot, e.g. png. */
  ext: string;
}

export interface PullProgress {
  status: string;
  /** The layer this line is about (sha256:…). */
  digest?: string;
  total?: number;
  completed?: number;
}

/** Some model chat templates reject system messages; fold the system prompt into the first user message. */
export function foldSystem(messages: ChatMessage[]): ChatMessage[] {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const rest = messages.filter((m) => m.role !== 'system');
  if (!system) return rest;
  const i = rest.findIndex((m) => m.role === 'user');
  if (i < 0) return [{ role: 'user', content: system }, ...rest];
  return rest.map((m, j) => (j === i ? { ...m, content: `${system}\n\n${m.content}` } : m));
}

export class ProviderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export async function checkResponse(res: Response, what: string): Promise<void> {
  if (res.ok) return;
  let detail = '';
  try {
    detail = (await res.text()).slice(0, 500);
  } catch {}
  throw new ProviderError(`${what} failed: HTTP ${res.status} ${detail}`.trim(), res.status);
}
