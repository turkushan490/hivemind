import type { JobServices, ModelServices } from './jobTools.js';
import { AUTO_TIER_TEXT, AUTO_TIERS, JUDGE_SYSTEM, REVIEW_SYSTEM, type AgentStep, type AutoTier, type CanvasNode, type DecisionEvent, type DecisionSpec, type NodeConfig, type ModelRef, type NodeType, type OutputFile, type SearchSource } from '@hivemind/shared';
import type { DecisionRequest, DecisionResult } from '../providers/decisions.js';
import type { ChatMessage } from '../providers/types.js';
import { DECIDE_NODE, DEFAULT_THRESHOLD, toView } from './decide.js';
import { ACTION_NODES } from './actions.js';
import { TRAINING_NODES } from './training.js';
import { PROJECT_NODES, type PauseServices, type ProjectServices } from './projects.js';
import { AGENT_NODES, type BrowserServices, type SandboxServices, type WorkspaceServices } from './agents.js';
import { AGENT_NODE } from './agent.js';
import { RESEARCH_NODES } from './research.js';
import { VOICE_NODES } from './voice.js';
import { PICTURE_NODES, pictureSearch } from './picture.js';
import { SKILL_NODE } from './skill.js';

/** What a model about to load needs, so other AI servers on the GPU only give memory back when it doesn't fit. */
export interface GpuNeed {
  /** The model: when it is already loaded, nothing needs freeing. */
  model?: string;
  /** Its size on disk; it needs about that much GPU memory, plus room for its context. */
  bytes?: number;
  /** It runs on one card beside other models (R308): only ComfyUI makes room, the models on the other cards stay. */
  beside?: boolean;
}

/**
 * A character's answer without its own name in front ("Jev: The lamp is off." → "The lamp is off."): small models add
 * it even when told not to, and the robot then says "Jev" out loud (owner, 2026-11-23).
 */
export function withoutOwnName(text: string, character?: string): string {
  if (!character) return text;
  const name = character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cut = text.replace(new RegExp(`^[\\s*_]*${name}[*_]*\\s*:[*_]*\\s*`, 'i'), '');
  return cut.trim() ? cut : text;
}

/** Output of an upstream node, as seen by the node that runs next. */
export interface NodeInput {
  nodeId: string;
  type: NodeType;
  label: string;
  text: string;
}

/** Things outside the graph a block may use. Missing services make those blocks fail with a clear message. */
export interface NodeServices {
  search?(query: string, opts: { source?: SearchSource; count?: number }): Promise<{ title: string; url: string; text: string }[]>;
  /** R302: finds pictures on the web and saves them in the files folder (Web search → pictures). */
  findPictures?(query: string, count: number, signal?: AbortSignal): Promise<{ file: OutputFile; url: string }[]>;
  /** The readable text of a public web page (Web search → read the pages found). */
  readPage?(url: string, maxChars?: number, find?: string): Promise<string>;
  memory?: {
    recall(key: string, limit: number): { text: string; at: string }[];
    save(key: string, text: string): void;
    /** The best matches for a query (full-text, BM25). */
    search?(key: string, query: string, limit: number): { text: string; score: number; at: string }[];
  };
  /** Writes into the files folder without overwriting; returns the path used. */
  saveFile?(path: string, data: Buffer | string): OutputFile;
  /** Unloads idle models of the local AI servers on this GPU host (before an image model needs the memory). */
  freeGpu?(hostKey: string, exceptProviderId?: string, need?: GpuNeed): Promise<void>;
  /** Home Assistant address and token (Settings → Home Assistant), or undefined when not set up. */
  homeAssistant?(): { url: string; token: string } | undefined;
  /** Training blocks: datasets, training jobs and deploying models, for the user who runs the canvas (not viewers). */
  training?: {
    addExamples(
      dataset: string,
      items: { input?: string; output?: string; system?: string; ref?: string; files?: string[] }[],
      opts: { review?: boolean; source: 'generated' | 'block'; kind?: 'text' | 'decision' | 'image'; question?: DecisionSpec },
    ): { name: string; added: number; items: number; pending: number; kind: string };
    sample(dataset: string, n: number): { input: string; output: string; system: string | null }[];
    startTrain(opts: {
      dataset: string;
      base: string;
      name: string;
      target?: string;
      epochs?: number;
      steps?: number;
      trigger?: string;
      flavor?: string;
      maxUsd?: number;
      /** Wait for the training window (Settings → Training). */
      nightly?: boolean;
    }): Promise<{ id: string; name: string; rows: number; state: string; kind?: string; backend?: string; estimateUsd?: number }>;
    /** Examples in the dataset that the last finished training of this model name did not have yet. */
    newExamples(dataset: string, name: string): number;
    /** Waits until a job is done, failed or cancelled; progress notes go to onProgress. */
    waitTrain(id: string, signal: AbortSignal, onProgress: (note: string) => void): Promise<{ state: string; error?: string; lora?: string }>;
    deploy(pattern: string, model: ModelRef): { canvases: number; blocks: number };
  };
  /** Reads a file from the files folder (images for box questions): only files of whoever runs it. */
  readFile?(path: string): Buffer;
  /** Webhook: may call addresses in the local network (runs of an admin; BLOCK_PRIVATE_ADDRESSES can still say no). */
  lanAllowed?: boolean;
  /** Project blocks: the projects of whoever runs the workflow. */
  projects?: ProjectServices;
  /** Pause blocks: wait for a person. */
  pause?: PauseServices;
  /** Puts a line in the Problems tab (something went wrong, but the run went on). */
  logProblem?(message: string): void;
  /**
   * Check picture block: the local picture check (CLIP + tags + caption) for a list of the runner's own pictures, in
   * one batch (one load, then unloaded). Only for the person who runs it (not viewers or limited tokens).
   */
  /** The Picture check bands from Settings (good from "pass", wrong under "doubt"). */
  pictureBands?(): { pass: number; doubt: number } | undefined;
  pictureCheck?(
    batch: import('../services/pictureCheck.js').PictureCheckBatch,
    o: { signal: AbortSignal; waitMs?: number; note?(t: string): void },
  ): Promise<import('../services/pictureCheck.js').PictureCheckOut | { busy: string }>;
  /** Voice blocks (HiveBot's Voice trainer): only for the person who runs it (not viewers or limited tokens). */
  voice?: {
    character(vars: Record<string, string> | undefined, question: string): string;
    files(question: string, folder?: string): string[];
    prep(files: string[], character: string, opts: { minSec?: number; maxSec?: number }): Promise<{
      clips: { path: string; seconds: number; db: number; source: string }[];
      dropped: Record<string, number>;
      files: { file: string; minutes: number; clips: number }[];
    }>;
    dataset(
      dataset: string,
      character: string,
      clips: { path: string; seconds: number; db: number; source: string }[],
      progress: (note: string) => void,
      signal?: AbortSignal,
    ): Promise<{ character: string; dataset: string; added: number; skipped: number; failed: number; clips: number; minutes: number }>;
    clone(dataset: string, name: string, count: number): { id: string; refs: { text: string }[]; minutes: number };
    speak(text: string, voice: string): Promise<{ file: OutputFile; note?: string }>;
    /** R178: starts a Piper voice training job (Lab → Voices); returns at once. */
    train?(voice: string, files: string[]): Promise<{ id: string; voice: string; state: string }>;
  };
  /** Skills (Settings → Skills): your own and the shared ones, by name. */
  skills?: {
    list(): { name: string; description: string }[];
    load(name: string): string | undefined;
    /** Locked: it exists, but only a hidden workflow may use it. */
    locked?(name: string): boolean;
    /** Skill block: a skill's files as they are (to edit it). */
    raw?(name: string): { path: string; text: string }[] | undefined;
    /** Skill block: save a SKILL.md as a skill (new, or the one with its name). */
    save?(md: string, name?: string): { name: string; created: boolean; locked: boolean };
  };
  /** Memory as MD files (H11): the owner's memory, for the readMemory / writeMemory blocks. */
  memoryFiles?: {
    tree(guest?: boolean): { path: string; title?: string }[];
    read(paths: string[], guest?: boolean): { path: string; content?: string }[];
    write(path: string, text: string, opts?: { mode?: 'replace' | 'append'; by?: string; guest?: boolean }): void;
    move(from: string, to: string, by?: string, guest?: boolean): void;
    remove?(path: string, guest?: boolean): void;
  };
  /** Shell block (H18): commands in /data/sandbox (admins and HiveBot workflows only). */
  sandbox?: SandboxServices;
  /** Browser block (H19): headless Chromium (admins and HiveBot workflows only). */
  browser?: BrowserServices;
  /** workflow block (H20): the characters' own workflows. */
  workspaces?: WorkspaceServices;
  /** Agent askCharacter (H21): runs a canvas (id or name) with these vars and waits for its answer. */
  askCanvas?(o: { canvas: string; question: string; vars: Record<string, string>; signal?: AbortSignal }): Promise<string>;
  /** R187: the chat agent does an Agent block's task in a HiveBot chat (services/hivebotAgentWork.ts); undefined = it may not. */
  chatAgent?(o: { toolSet?: 'chat' | 'own'; task: string; character?: string; signal?: AbortSignal; onStep?: (note: string) => void }): Promise<string | undefined>;
  /** runWorkflow block (H12): start another canvas as a background job (shows in /api/robot/jobs). */
  runCanvas?(o: { canvas: string; question: string; priority?: number; title?: string; character?: string; vars?: Record<string, string>; timeLimitMin?: number }): Promise<{ jobId: string; runId: string; title: string }>;
  /** H37.1: the background jobs started from this run's job: look, wait, pause, resume, cancel. */
  jobs?: JobServices;
  /** H37.8: the loaded models, unloading them, giving ComfyUI's GPU memory back, every model name. */
  models?: ModelServices;
  /** H37.5: a run paused by its owner waits here (the Agent block between its steps). */
  hold?(): Promise<void>;
  /** H37.5: how long (ms) this run has stood still so far: paused, or waiting for its owner or the GPU question. */
  stoodStill?(): number;
  /** H37.9: tells the owner of a background job that something failed three times in a row. */
  failedThree?(text: string): void;
  /**
   * callWorkflow block (H6): run another saved canvas (id or name) inline and wait for its final answer. The vars are
   * passed on (with a hidden depth counter the service uses to stop runaway recursion). Status is the sub-run's status.
   */
  callCanvas?(o: { canvas: string; question: string; vars?: Record<string, string>; signal?: AbortSignal }): Promise<{ answer: string; status: string; canvas: string }>;
}

/** A chat sent through /v1: its system messages and the turns before the last question. */
export interface ChatContext {
  system: string;
  history: ChatMessage[];
}

export interface NodeContext {
  node: CanvasNode;
  question: string;
  /** Named values sent with the run (POST /api/runs vars), filled in as {{vars.name}}. */
  vars: Record<string, string>;
  /** {{system}} and {{history}}: the conversation that came in over /v1 (empty otherwise). */
  chat?: ChatContext;
  inputs: NodeInput[];
  /** Blocks wired after this one (for the Router). */
  outgoing: { id: string; label: string; type: NodeType }[];
  /** Streams one model call; token events are emitted by the engine. Defaults to the block's own model. */
  /** opts.quiet: its tokens are not shown (a check). opts.fresh: its answer replaces the text shown so far. */
  /** opts.roomFactor: this call may write that many times the block's token limit (at most 32768), e.g. 2 after a cut-off. */
  callModel(messages: ChatMessage[], model?: ModelRef, opts?: { json?: boolean; quiet?: boolean; fresh?: boolean; roomFactor?: number }): Promise<string>;
  /** Whether the last callModel answer stopped at the token limit (cut off), and at which limit. */
  lastCutOff?(): { cut: boolean; limit?: number };
  /** Settings → Access: may the person who runs this use that model? (Auto model only picks allowed ones.) */
  allowedModel?(model: ModelRef): boolean;
  /** Router: only these outgoing blocks run; the others are skipped. */
  choose(targetIds: string[]): void;
  /** A short status line shown on the block while it works (with a decision: the probability bars). */
  progress(note: string, decision?: DecisionEvent): void;
  /** Sends a short line to the robot/client right away (H12 sayNow), without waiting for the answer. */
  say?(text: string, opts?: { urgent?: boolean }): void;
  /** H37.4: an Agent block's step (shown on the block, and in its job's progress). */
  agentStep?(step: AgentStep, note: string): void;
  /** Asks a decision model (the block's own, or the one given); usage and cost are recorded like model calls. */
  decide(req: Omit<DecisionRequest, 'model'>, model?: ModelRef): Promise<DecisionResult>;
  /** Judge / Vote: which wired-in block gave the best answer, out of which ones (for the leaderboard). */
  pickWinner?(winnerNodeId: string, contenderNodeIds: string[]): void;
  /** Makes images with the block's (image) model; they are saved and attached to the block. */
  generateImage(prompt: string): Promise<OutputFile[]>;
  /** Shows a file this block wrote on the block and in the final answer. */
  attach(file: OutputFile): void;
  services: NodeServices;
  /** Aborted when the run is cancelled. */
  signal?: AbortSignal;
}

export interface NodeDefinition {
  /** Needs config.model. */
  usesModel: boolean;
  /** This configuration needs no config.model / config.models after all (Auto model, Jev router, Jev scoring). */
  modelOptional?(c: NodeConfig): boolean;
  /** R276: with this configuration the block never calls its model, so it does not take the GPU. */
  callsNoModel?(c: NodeConfig): boolean;
  /** A readable problem with the configuration, checked before the run starts. */
  check?(c: NodeConfig): string | undefined;
  /** Needs config.models with at least this many models. */
  minModels?: number;
  execute(ctx: NodeContext): Promise<string>;
}

/** H37.6: a job's time limit in minutes; 0 = none, at most two weeks. */
const jobLimitProblem = (c: NodeConfig) =>
  c.jobTimeLimitMin !== undefined && !(Number.isFinite(c.jobTimeLimitMin) && c.jobTimeLimitMin >= 0 && c.jobTimeLimitMin <= 20_160) ? 'Job time limit: 0–20160 minutes (0 = no limit)' : undefined;

/** Parse a list of memory file paths from text: a JSON array, or one per line / comma-separated. Keeps .md paths. */
export function memoryPathList(spec: string): string[] {
  const s = (spec ?? '').trim();
  if (!s) return [];
  let items: string[] = [];
  if (s.startsWith('[')) {
    try {
      items = (JSON.parse(s) as unknown[]).map((x) => String(x));
    } catch {
      /* fall through */
    }
  }
  if (!items.length) items = s.split(/[\n,]+/);
  return [...new Set(items.map((p) => p.trim().replace(/^["'\-\s]+|["'\s]+$/g, '')).filter((p) => p.endsWith('.md')))];
}

/** Earlier chat turns as "User: …" / "Assistant: …" text. */
export const historyText = (history: ChatMessage[]) =>
  history.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.content}`).join('\n\n');

/**
 * Fills {{question}}, {{inputs}} ({{input}} = the same, or the question when nothing is wired in), {{system}}, {{history}}, {{now}} ("2026-11-27 14:05", local time) and {{vars.name}}
 * in one pass, so text that came in is never filled in again. An unknown var becomes empty.
 */
/** "2026-11-27 14:05" in the server's time zone (TZ). */
export const nowText = () => new Date().toLocaleString('sv-SE', { timeZone: process.env.TZ || undefined }).slice(0, 16);

export const fill = (tpl: string, ctx: Pick<NodeContext, 'question' | 'vars'> & { chat?: ChatContext }, inputs = '') =>
  tpl.replace(/\{\{\s*(question|inputs?|system|history|now|session\.history|session\.character|vars\.([a-zA-Z0-9_]{1,40}))\s*\}\}/g, (_, k: string, name?: string) => {
    if (name !== undefined) return ctx.vars?.[name] ?? '';
    // H30: the session's conversation (it comes in as the chat history) and its character.
    if (k === 'session.history') return historyText(ctx.chat?.history ?? []);
    if (k === 'session.character') return ctx.vars?.character ?? '';
    if (k === 'question') return ctx.question;
    if (k === 'input') return inputs || ctx.question;
    if (k === 'system') return ctx.chat?.system ?? '';
    if (k === 'history') return historyText(ctx.chat?.history ?? []);
    if (k === 'now') return nowText();
    return inputs;
  });

/** The answer without ``` fences, parsed as JSON; throws with the parser's message. */
export function parseJson(text: string): unknown {
  const t = text.trim();
  const body = t.match(/^```[\w-]*\s*\n?([\s\S]*?)\n?```$/)?.[1] ?? fenced(t, ['json', '']) ?? t;
  return JSON.parse(body.trim());
}

/**
 * parseJson, and when that fails the usual small-model slips are mended before giving up: thinking text before the
 * JSON (<think>…</think>), a sentence around it, a code fence in the middle, trailing commas. Never invents content:
 * a JSON that was cut off stays invalid. Throws the first parser's message.
 */
export function parseJsonLoose(text: string): unknown {
  try {
    return parseJson(text);
  } catch (err) {
    let t = text.includes('</think>') ? text.slice(text.lastIndexOf('</think>') + 8) : text;
    t = fenced(t, ['json', '']) ?? t;
    const start = t.search(/[[{]/);
    const close = t[start] === '[' ? ']' : '}';
    const end = t.lastIndexOf(close);
    if (start >= 0 && end > start) {
      const body = t.slice(start, end + 1);
      for (const candidate of [body, body.replace(/,\s*([}\]])/g, '$1')]) {
        try {
          return JSON.parse(candidate);
        } catch {
          /* next */
        }
      }
    }
    throw err;
  }
}

/** The biggest room a retry after a cut-off asks for (tokens), as a multiple of the block's limit. */
const ROOM_STEPS = [2, 4];

/**
 * JSON mode: asks for JSON (with the block's schema in the system prompt), checks it, and asks once more
 * with the parser's error when it isn't valid. Returns the normalised JSON text.
 * An answer that was cut off at the token limit is not "fixed" with the same small limit (it would be cut off at the
 * same place again): it is asked again with 2x, then 4x the room.
 */
export async function jsonCall(ctx: NodeContext, messages: ChatMessage[], model?: ModelRef, opts: { fresh?: boolean } = {}): Promise<string> {
  const schema = ctx.node.config.jsonSchema?.trim();
  const rule = `Reply with only valid JSON, no other text.${schema ? `\nThe JSON must have this shape:\n${schema}` : ''}`;
  const sys = messages.findIndex((m) => m.role === 'system');
  const asked: ChatMessage[] =
    sys >= 0 ? messages.map((m, i) => (i === sys ? { ...m, content: `${m.content}\n\n${rule}` } : m)) : [{ role: 'system', content: rule }, ...messages];
  // Some models loop on whitespace in Ollama's JSON mode until it stops them: then ask once without it.
  const reply = await ctx.callModel(asked, model, { json: true, ...opts }).catch((err: Error) => {
    if (!/repeat limit/i.test(err.message)) throw err;
    ctx.progress('The model looped in JSON mode — asking again without it');
    return ctx.callModel(asked, model, opts);
  });
  try {
    return JSON.stringify(parseJsonLoose(reply));
  } catch (err) {
    let cut = ctx.lastCutOff?.();
    if (cut?.cut) {
      // Cut off: the whole answer again with more room (not the broken one back, that only fills the context).
      for (const factor of ROOM_STEPS) {
        ctx.progress(`The JSON was cut off at the ${cut.limit ? `${cut.limit}-token` : 'token'} limit — asking again with ${factor}x the room`);
        const longer = await ctx.callModel(asked, model, { json: true, fresh: true, roomFactor: factor });
        try {
          return JSON.stringify(parseJsonLoose(longer));
        } catch {
          cut = ctx.lastCutOff?.();
          if (!cut?.cut) break;
        }
      }
      const limit = ctx.node.config.maxTokens;
      throw new Error(
        `Invalid JSON after repair: the answer is longer than the block's token limit${limit ? ` (${limit}, also tried ${Math.min(32768, limit * ROOM_STEPS[ROOM_STEPS.length - 1])})` : ''} and was cut off — raise "Max tokens" on this block or ask for a shorter answer`,
      );
    }
    ctx.progress('Answer was not valid JSON — asking for a fix');
    const fixed = await ctx.callModel(
      [...asked, { role: 'assistant', content: reply }, { role: 'user', content: `Your last answer was not valid JSON: ${(err as Error).message}. Reply with only the corrected JSON.` }],
      model,
      { json: true, fresh: true },
    );
    try {
      return JSON.stringify(parseJsonLoose(fixed));
    } catch (e2) {
      throw new Error(`Invalid JSON after repair: ${(e2 as Error).message.slice(0, 160)}${ctx.lastCutOff?.().cut ? ' (the answer was cut off at the token limit)' : ''}`);
    }
  }
}

/**
 * The things to look up in a text: a JSON list, or {"research" | "queries" | "search" | "lookup": [...]} (a plan),
 * else one per line. Empty lines and bullets are left out.
 */
export function researchList(text: string): string[] {
  try {
    const j = parseJson(text) as unknown;
    const list = Array.isArray(j) ? j : j && typeof j === 'object' ? ['research', 'queries', 'search', 'lookup'].map((k) => (j as Record<string, unknown>)[k]).find(Array.isArray) : undefined;
    if (Array.isArray(list)) return list.map((x) => (typeof x === 'string' ? x : typeof x === 'object' && x ? String((x as { query?: unknown }).query ?? JSON.stringify(x)) : String(x))).map((x) => x.trim().slice(0, 300)).filter(Boolean);
    if (j && typeof j === 'object') return [];
  } catch {}
  return text
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim())
    // "NONE": a model that found nothing to look up.
    .filter((l) => l && !/^(none|nothing|n\/a|-+)\.?$/i.test(l))
    .map((l) => l.slice(0, 300));
}

/** Calls the block's model, in JSON mode when the block asks for it. */
const ask = (ctx: NodeContext, messages: ChatMessage[], model?: ModelRef) => (ctx.node.config.json ? jsonCall(ctx, messages, model) : ctx.callModel(messages, model));

const withSystem = (system: string | undefined, user: string): ChatMessage[] =>
  system ? [{ role: 'system', content: system }, { role: 'user', content: user }] : [{ role: 'user', content: user }];

/** The memory key after filling in {{vars.name}} (one memory per campaign: "dnd:{{vars.tableId}}"); trimmed, at most 120 chars, "default" when empty. */
export function memoryKey(tpl: string | undefined, ctx: Pick<NodeContext, 'question' | 'vars'>): string {
  return fill(tpl ?? '', ctx).trim().slice(0, 120).trim() || 'default';
}

/** Upstream results that are more than the bare question. */
export const answers = (inputs: NodeInput[]) => inputs.filter((i) => i.type !== 'input');

/** A label or value compared loosely: lower case, letters and digits only. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Text without the "### label" header lines that labelled() puts in front of each input. */
export const stripHeaders = (text: string) => text.replace(/^###[^\n]*\n?/gm, '');

export function labelled(inputs: NodeInput[]): string {
  return inputs.map((i) => `### ${i.label}\n${i.text}`).join('\n\n');
}

/** "2026-10-26_14-05" for file names. */
const stamp = () => new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'answer';

/** The contents of the first ``` block (optionally of a given language), or undefined. */
function fenced(text: string, langs?: string[]): string | undefined {
  for (const m of text.matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/g)) {
    if (!langs || langs.includes(m[1].toLowerCase())) return m[2].trim();
  }
}

const letter = (i: number) => String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : '');
const modelName = (m: ModelRef) => m.model.split('/').pop()!.replace(/:latest$/, '');

/** Takes the judge's "BEST: 2" line off its answer. */
export function splitBest(reply: string): { text: string; best?: number } {
  let best: number | undefined;
  const text = reply
    .replace(/^[ \t>*_#]*best(?: answer)?[*_]*\s*[:=]\s*[*_]*\s*(?:answer\s*)?#?(\d+)[^\n]*$/gim, (_, n: string) => {
      best = Number(n);
      return '';
    })
    .trimEnd();
  return { text, best };
}

/** Extra material (search results, files, memory) wired into a block, as a context section. */
function context(inputs: NodeInput[]): string {
  const prev = answers(inputs);
  return prev.length ? `\n\nUse this material:\n\n${labelled(prev)}` : '';
}

const modelLabel = (m: ModelRef) => m.model.split('/').pop()!.replace(/:latest$/, '');

/**
 * Auto model (the Jev router): a decision model reads the question and picks a model size; under the threshold
 * it moves up one size, because a too-small model is the costly mistake. Returns the model that answers.
 */
export async function autoModel(ctx: NodeContext, state: string): Promise<ModelRef> {
  return (await autoPick(ctx, state)).model;
}

/** The Auto model's pick: the size, its model, and every size that may be used (for falling back). */
async function autoPick(ctx: NodeContext, state: string): Promise<{ tier: AutoTier; model: ModelRef; tiers: AutoTier[]; deciderMs?: number }> {
  const a = ctx.node.config.auto ?? {};
  const filled = AUTO_TIERS.filter((t) => a[t]);
  if (!filled.length) throw new Error('Auto model: fill in at least one size (small / medium / large / local)');
  // Only sizes whose model the person may use (Settings → Access) take part.
  const tiers = filled.filter((t) => !ctx.allowedModel || ctx.allowedModel(a[t]!));
  if (!tiers.length) throw new Error(`You can't use ${a[filled[0]]!.model} (ask the admin to add it to your access)`);
  if (tiers.length === 1) return { tier: tiers[0], model: a[tiers[0]]!, tiers };
  if (!a.decider) throw new Error('Auto model: pick the decision model that chooses the size');
  const criteria = Object.fromEntries(tiers.map((t) => [t, AUTO_TIER_TEXT[t]]));
  const spec = { type: 'choice' as const, instructions: 'Which size of AI model does this request need to be answered correctly?', criteria };
  ctx.progress('Choosing a model size…');
  const r = await ctx.decide({ state: state.slice(0, 50_000), questions: { route: spec } }, a.decider);
  const ans = r.answers.route;
  const threshold = ctx.node.config.threshold ?? DEFAULT_THRESHOLD;
  let pick: AutoTier = ans?.type === 'choice' && tiers.includes(ans.choice as AutoTier) ? (ans.choice as AutoTier) : tiers[tiers.length - 1];
  const top = ans?.type === 'choice' ? (ans.probabilities[pick] ?? 0) : 0;
  let moved = false;
  if (top < threshold && pick !== tiers[tiers.length - 1]) {
    pick = tiers[tiers.indexOf(pick) + 1];
    moved = true;
  }
  const model = a[pick]!;
  const view = toView('route', ans ?? { type: 'refusal' }, spec);
  const route = `${pick}: ${modelLabel(model)}`;
  ctx.progress(`${moved ? `Only ${Math.round(top * 100)}% sure — one size up ` : ''}→ ${route}`, { model: r.model, ms: r.ms, answers: [view], threshold, route });
  return { tier: pick, model, tiers, deciderMs: r.ms };
}

/**
 * A model call that failed in a way another model may not: the model is gone (404, "not found"), a rate limit (429),
 * the provider's server (5xx) or the network. Time limits, refusals and cancels are not.
 */
export function canFallBack(err: unknown): boolean {
  const e = err as { status?: number; statusCode?: number; message?: string };
  const status = e.status ?? e.statusCode;
  const msg = String(e.message ?? '');
  if (status === 403 || /You can't use|Cancelled|Stopped|was stopped after/i.test(msg)) return false;
  if (status === 404 || status === 429 || (status !== undefined && status >= 500)) return true;
  if (status === 400 && /model|not found|no longer available|does not exist|unknown/i.test(msg)) return true;
  return /HTTP (404|429|5\d\d)\b|no longer available|model .*not found|not found.*model|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|network/i.test(msg);
}

/** Sizes to try after one failed: the next ones down first (cheaper, usually faster), then the ones up. */
export function fallbackOrder(tiers: AutoTier[], failed: AutoTier): AutoTier[] {
  const i = tiers.indexOf(failed);
  return [...tiers.slice(0, i).reverse(), ...tiers.slice(i + 1)];
}

/** Force mode: the skills that were loaded, for the reminder and the check of the answer. */
export interface ForcedSkills {
  names: string[];
  texts: string[];
}

/**
 * Skills (Settings → Skills) in a block's system prompt. Fixed: the skills named on the block. Auto: a short first
 * call with the block's model picks 0-3 from the list of names and descriptions. Force: the named skills go first in
 * the system prompt, a reminder ends the user message (skillReminder) and the answer is checked once (enforceSkills).
 * The run shows which were loaded.
 */
export async function prepareSkills(ctx: NodeContext, system: string | undefined): Promise<{ system: string | undefined; force?: ForcedSkills }> {
  const c = ctx.node.config;
  const mode = c.skillMode ?? (c.skills?.length ? 'fixed' : 'off');
  const svc = ctx.services.skills;
  if (mode === 'off' || !svc) return { system };
  let names: string[] = [];
  if (mode === 'fixed' || mode === 'force') {
    names = (c.skills ?? []).filter(Boolean);
  } else {
    const all = svc.list();
    if (!all.length) return { system };
    ctx.progress('Choosing skills…');
    const prev = answers(ctx.inputs);
    const task = `${ctx.question}${prev.length ? `\n\n${labelled(prev).slice(0, 4000)}` : ''}`.slice(0, 6000);
    const list = all.map((s) => `- ${s.name}: ${s.description}`).join('\n');
    const reply = await ctx.callModel(
      withSystem(
        'You pick which skills (instructions written for an AI) help with a task. Reply with the names of 0 to 3 skills that clearly fit, one per line, exactly as written, or NONE. Nothing else.',
        `Task:\n${task}\n\nSkills:\n${list}`,
      ),
    );
    const lower = reply.toLowerCase();
    names = all.filter((s) => lower.includes(s.name.toLowerCase())).slice(0, 3).map((s) => s.name);
  }
  const loaded: string[] = [];
  const parts: string[] = [];
  const missing: string[] = [];
  for (const n of names) {
    const text = svc.load(n);
    if (text) {
      loaded.push(n);
      parts.push(text);
    } else missing.push(n);
  }
  if (missing.length && mode !== 'auto') {
    const locked = missing.filter((n) => svc.locked?.(n));
    const gone = missing.filter((n) => !locked.includes(n));
    if (locked.length) ctx.progress(`Skill locked: ${locked.join(', ')}. Only a hidden workflow (Unlocked) can use it: open it from the Unlocked folder and run it there`);
    if (gone.length) ctx.progress(`Skill not found: ${gone.join(', ')}`);
  }
  if (!loaded.length) {
    if (mode === 'auto') ctx.progress('No skill fits this task');
    return { system };
  }
  ctx.progress(`Skills loaded: ${loaded.join(', ')}`);
  if (mode === 'force') {
    // Force: the skills come first, before the block's own instructions, so the model reads them as the rules.
    const block = `SKILLS: the person's own instructions. You MUST follow every rule in them, always. Where anything later (the block's instructions, its settings, sizes, steps, format, style, words to use or avoid) says something different, the skill wins.\n\n${parts.join('\n\n---\n\n')}\n\n(End of skills. They win over every instruction below.)`;
    return { system: system ? `${block}\n\n${system}` : block, force: { names: loaded, texts: parts } };
  }
  // The person's skills win: where a skill says something else than the block's own instructions (settings, format,
  // style, words to use or avoid), the model follows the skill.
  const block = `SKILLS: the person's own instructions. Follow them exactly where they apply. Where a skill says something different from the instructions above (settings, sizes, steps, format, style, words to use or avoid), the skill wins.\n\n${parts.join('\n\n---\n\n')}\n\n(End of skills. Remember: where they apply, the skills above win over every other instruction.)`;
  return { system: system ? `${system}\n\n${block}` : block };
}

/** The block's system prompt with its skills (see prepareSkills). */
export async function withSkills(ctx: NodeContext, system: string | undefined): Promise<string | undefined> {
  return (await prepareSkills(ctx, system)).system;
}

/** A skill's key rules, short: its bullet / numbered lines (else its first lines), at most ~400 characters. */
export function keyRules(text: string): string {
  // The loaded text starts "## Skill: name" and the description line.
  const body = text.replace(/^## Skill: [^\n]*\n[^\n]*\n/, '').replace(/^---\n[\s\S]*?\n---\n/, '');
  const lines = body.split('\n').map((l) => l.trim()).filter((l) => l && !/^#+\s/.test(l) && !/^```/.test(l));
  const rules = lines.filter((l) => /^([-*•]|\d+[.)])\s+/.test(l)).map((l) => l.replace(/^([-*•]|\d+[.)])\s+/, ''));
  let out = '';
  for (const l of rules.length ? rules : lines) {
    const next = out ? `${out}; ${l}` : l;
    if (next.length > 400) {
      if (!out) out = `${l.slice(0, 397)}…`;
      break;
    }
    out = next;
  }
  return out;
}

/** Force mode: the reminder at the end of the user message, one line per skill. */
export const skillReminder = (f: ForcedSkills) =>
  `REMINDER: follow the skills in the system prompt exactly; they win over everything else.\n${f.names.map((n, i) => `- Follow skill ${n}: ${keyRules(f.texts[i]) || 'all of its rules'}`).join('\n')}`;

/** The messages with the reminder added to the last user message. */
export function remindSkills(messages: ChatMessage[], f: ForcedSkills | undefined): ChatMessage[] {
  if (!f) return messages;
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0) return [...messages, { role: 'user', content: skillReminder(f) }];
  return messages.map((m, j) => (j === i ? { ...m, content: `${m.content}\n\n${skillReminder(f)}` } : m));
}

const SKILL_CHECK_SYSTEM =
  'You check an answer against the rules of some skills (instructions the person wrote for an AI). List every rule of the skills the answer breaks (a setting, size, step, format, style or word it gets wrong or leaves out). Rules that do not apply to this task are not broken. Reply with only JSON: {"ok": true, "broken": []} when no rule is broken, else {"ok": false, "broken": ["<the rule, and what the answer does instead>", ...]}.';

/**
 * Force mode, after the answer: one check with the same model (its tokens are not shown). When a rule is broken, the
 * model is asked once more for a corrected answer naming those rules, and that answer is used (it replaces the one
 * shown). Never more than one retry; a check that fails keeps the first answer.
 */
export async function enforceSkills(ctx: NodeContext, f: ForcedSkills | undefined, messages: ChatMessage[], answer: string, model?: ModelRef): Promise<string> {
  if (!f) return answer;
  const task = messages.filter((m) => m.role === 'user').at(-1)?.content ?? ctx.question;
  let broken: string[];
  try {
    ctx.progress('Checking the answer against the skills…');
    const reply = await ctx.callModel(
      withSystem(SKILL_CHECK_SYSTEM, `Skills:\n\n${f.texts.join('\n\n---\n\n')}\n\nTask:\n${task.slice(0, 20_000)}\n\nAnswer:\n${answer.slice(0, 60_000)}`),
      model,
      { json: true, quiet: true },
    );
    const j = parseJson(reply) as { ok?: unknown; broken?: unknown };
    if (!j || typeof j !== 'object' || typeof j.ok !== 'boolean') throw new Error('the check did not say ok true or false');
    broken = Array.isArray(j.broken) ? j.broken.map((b) => (typeof b === 'string' ? b : JSON.stringify(b)).trim()).filter(Boolean) : [];
    if (j.ok && broken.length === 0) {
      ctx.progress('Skills checked: ok');
      return answer;
    }
    if (!broken.length) broken = ['(the check gave no rule: follow every rule of the skills)'];
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    ctx.progress(`Skills check failed (${(err as Error).message.slice(0, 120)}): kept the first answer`);
    return answer;
  }
  const fix: ChatMessage[] = [
    ...messages,
    { role: 'assistant', content: answer },
    {
      role: 'user',
      content: `Your answer breaks these rules of the skills (${f.names.join(', ')}):\n${broken.map((b) => `- ${b}`).join('\n')}\n\nWrite the whole answer again, corrected, so it follows every rule of the skills. Reply with only the corrected answer.`,
    },
  ];
  try {
    const fixed = ctx.node.config.json ? await jsonCall(ctx, fix, model, { fresh: true }) : await ctx.callModel(fix, model, { fresh: true });
    if (!fixed.trim()) throw new Error('empty answer');
    ctx.progress(`Skills: fixed ${broken.length} rule${broken.length === 1 ? '' : 's'}`);
    return fixed;
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    ctx.progress(`Skills: the corrected answer failed (${(err as Error).message.slice(0, 120)}): kept the first answer`);
    return answer;
  }
}

const QUALITY_LEVELS = ['Wrong, off-topic or unhelpful', 'Partly right or incomplete', 'Mostly right and useful', 'Correct, complete and clear'];

/**
 * Jev scoring for Judge / Vote: every answer is scored on one quality scale (~0.1 s each), best first.
 * The scores show as bars on the block.
 */
export async function jevRank(ctx: NodeContext, candidates: NodeInput[]): Promise<{ input: NodeInput; score: number }[]> {
  const spec = { type: 'score' as const, instructions: 'How well does the Answer answer the Question?', criteria: QUALITY_LEVELS };
  ctx.progress(`Jev is scoring ${candidates.length} answers…`);
  const results = await Promise.all(
    candidates.map((c) => ctx.decide({ state: `Question: ${ctx.question}\n\nAnswer:\n${c.text}`.slice(0, 100_000), questions: { quality: spec } }, ctx.node.config.jevScore)),
  );
  const ranked = candidates
    .map((input, i) => {
      const a = results[i].answers.quality;
      return { input, score: a?.type === 'score' ? a.score : 0, view: toView(input.label, a ?? { type: 'refusal' }, spec) };
    })
    .sort((a, b) => b.score - a.score);
  ctx.progress(`Jev ranking: ${ranked.map((r) => `${r.input.label} ${r.score.toFixed(2)}`).join(' · ')}`, {
    model: results[0]?.model ?? '',
    ms: Math.max(...results.map((r) => r.ms)),
    answers: ranked.map((r) => r.view),
    route: ranked[0]?.input.label,
  });
  return ranked;
}

export const NODES: Record<NodeType, NodeDefinition> = {
  input: {
    usesModel: false,
    check: jobLimitProblem,
    async execute(ctx) {
      return ctx.question;
    },
  },

  llm: {
    usesModel: true,
    modelOptional: (c) => !!c.auto,
    check: (c) => (c.auto && !AUTO_TIERS.some((t) => c.auto![t]) ? 'Auto model: fill in at least one size' : undefined),
    async execute(ctx) {
      const prev = answers(ctx.inputs);
      const { prompt } = ctx.node.config;
      const { system, force } = await prepareSkills(ctx, ctx.node.config.system && fill(ctx.node.config.system, ctx, labelled(prev)));
      let user: string;
      if (prompt) user = fill(prompt, ctx, labelled(prev));
      else if (prev.length === 0) user = ctx.question;
      else user = `Question: ${ctx.question}\n\nInput from previous steps:\n\n${labelled(prev)}\n\nUse this input to answer the question.`;
      if (force) user = `${user}\n\n${skillReminder(force)}`;
      const messages =
        ctx.node.config.useMessages && ctx.chat
          ? // The real conversation: system prompts, the earlier turns, then this block's prompt.
            (() => {
              const sys = [system, ctx.chat!.system].filter(Boolean).join('\n\n');
              return [...(sys ? [{ role: 'system' as const, content: sys }] : []), ...ctx.chat!.history, { role: 'user' as const, content: user }];
            })()
          : withSystem(system, user);
      // A fixed model answers as it is (no fallback).
      if (!ctx.node.config.auto) return withoutOwnName(await enforceSkills(ctx, force, messages, await ask(ctx, messages)), ctx.vars.character);
      // Auto: the decision model picks which model answers, from the question (and what is wired in).
      const pick = await autoPick(ctx, prev.length ? `${ctx.question}\n\n${labelled(prev)}` : ctx.question);
      const a = ctx.node.config.auto;
      let tier = pick.tier;
      const tried = new Set<AutoTier>();
      for (;;) {
        tried.add(tier);
        try {
          const first = await ask(ctx, messages, a[tier]!);
          return withoutOwnName(await enforceSkills(ctx, force, messages, first, a[tier]!), ctx.vars.character);
        } catch (err) {
          // A model that is gone, rate-limited or down: the answer still comes, from another size.
          const next = canFallBack(err) && !ctx.signal?.aborted ? fallbackOrder(pick.tiers, pick.tier).find((t) => !tried.has(t)) : undefined;
          if (!next) throw err;
          const why = (err as Error).message.slice(0, 160);
          const route = `${next}: ${modelLabel(a[next]!)}`;
          ctx.progress(`${tier} failed (${modelLabel(a[tier]!)}: ${why}) → ${route}`, { model: '', ms: 0, answers: [], route });
          ctx.services.logProblem?.(`Auto model: ${tier} (${a[tier]!.model}) failed: ${why} — answered with ${next} (${a[next]!.model})`);
          tier = next;
        }
      }
    },
  },

  review: {
    usesModel: true,
    async execute(ctx) {
      const prev = answers(ctx.inputs);
      if (prev.length === 0) throw new Error('Review needs at least one answer as input');
      // Anonymous: reviewers only see letters, not model names.
      const body = prev.map((p, i) => `### Answer ${letter(i)}\n${p.text}`).join('\n\n');
      const user = fill(ctx.node.config.prompt ?? 'Question: {{question}}\n\n{{inputs}}', ctx, body);
      const { system, force } = await prepareSkills(ctx, ctx.node.config.system ? fill(ctx.node.config.system, ctx) : REVIEW_SYSTEM);
      const messages = remindSkills(withSystem(system, user), force);
      return enforceSkills(ctx, force, messages, await ctx.callModel(messages));
    },
  },

  judge: {
    usesModel: true,
    async execute(ctx) {
      let prev = answers(ctx.inputs);
      if (prev.length === 0) throw new Error('Judge needs at least one answer as input');
      // Jev pre-ranking: the judge reads the answers best first, with their scores.
      const scores = new Map<string, number>();
      if (ctx.node.config.jevScore) {
        const reviews = prev.filter((p) => p.type === 'review');
        const ranked = await jevRank(ctx, prev.filter((p) => p.type !== 'review'));
        ranked.forEach((r) => scores.set(r.input.nodeId, r.score));
        prev = [...ranked.map((r) => r.input), ...reviews];
      }
      const scoreNote = (p: NodeInput) => (scores.has(p.nodeId) ? `, Jev score ${scores.get(p.nodeId)!.toFixed(2)}/${QUALITY_LEVELS.length - 1}` : '');
      const body = prev
        .map((p, i) => (p.type === 'review' ? `### Review (${p.label})\n${p.text}` : `### Answer ${i + 1} (${p.label}${scoreNote(p)})\n${p.text}`))
        .join('\n\n');
      const contenders = prev.map((p, i) => ({ p, n: i + 1 })).filter(({ p }) => p.type !== 'review');
      let user = fill(ctx.node.config.prompt ?? 'Question: {{question}}\n\n{{inputs}}', ctx, body);
      const { system: judgeSystem, force } = await prepareSkills(ctx, ctx.node.config.system ? fill(ctx.node.config.system, ctx) : JUDGE_SYSTEM);
      // With two or more answers the judge also names the best one, for the leaderboard; that line is removed again.
      if (ctx.node.config.json) {
        const asked = remindSkills(withSystem(judgeSystem, user), force);
        return enforceSkills(ctx, force, asked, await jsonCall(ctx, asked));
      }
      if (contenders.length >= 2) user += `\n\nAfter your final answer, add one last line exactly like "BEST: <number>" with the number of the best single answer (${contenders.map((c) => c.n).join(', ')}).`;
      const asked = remindSkills(withSystem(judgeSystem, user), force);
      const { text, best } = splitBest(await enforceSkills(ctx, force, asked, await ctx.callModel(asked)));
      const winner = contenders.find((c) => c.n === best);
      if (winner) {
        ctx.pickWinner?.(winner.p.nodeId, contenders.map((c) => c.p.nodeId));
        ctx.progress(`Best answer: ${winner.p.label}`);
      }
      return text;
    },
  },

  output: {
    usesModel: false,
    async execute(ctx) {
      const prev = answers(ctx.inputs);
      return prev.map((p) => p.text).join('\n\n---\n\n');
    },
  },

  // ---- Logic ----

  router: {
    usesModel: true,
    modelOptional: (c) => (c.decideWith === 'jev' && !!c.decider) || !!c.routeBy?.trim(),
    check: (c) => (c.decideWith === 'jev' && !c.decider && !c.routeBy?.trim() ? 'Router: pick the decision model that chooses the route' : undefined),
    async execute(ctx) {
      const options = ctx.outgoing;
      if (options.length === 0) throw new Error('Wire the Router to the blocks it can choose between');
      const passOn = answers(ctx.inputs).length ? labelled(answers(ctx.inputs)) : ctx.question;
      if (options.length === 1) {
        ctx.choose([options[0].id]);
        return passOn;
      }
      // H14.3: route by a value (e.g. {{vars.character}}) without a model: the branch whose name is that value
      // (no case, spaces or punctuation), else one named "else"/"other"/"default", else the first.
      if (ctx.node.config.routeBy?.trim()) {
        const value = norm(fill(ctx.node.config.routeBy, ctx, ctx.inputs.map((i) => i.text).join('\n')));
        const hit = options.filter((o) => norm(o.label) === value).map((o) => o.id);
        const pick = hit.length ? hit : options.filter((o) => /^(else|other|default|otherwise)$/.test(norm(o.label))).map((o) => o.id);
        const ids = pick.length ? pick : [options[0].id];
        ctx.choose(ids);
        ctx.progress(`Route: ${options.find((o) => o.id === ids[0])?.label} (by value "${value.slice(0, 40)}")`);
        return passOn;
      }
      if (ctx.node.config.decideWith === 'jev' && ctx.node.config.decider) {
        // Jev: one choice question over the branch names, ~0.1 s instead of a model call.
        const names = [...new Set(options.map((o) => o.label))];
        const spec = { type: 'choice' as const, instructions: 'Which of these should handle this request?', criteria: Object.fromEntries(names.map((n) => [n, n])) };
        ctx.progress('Choosing a route…');
        const r = await ctx.decide({ state: `${ctx.question}${context(ctx.inputs)}`.slice(0, 50_000), questions: { route: spec } }, ctx.node.config.decider);
        const ans = r.answers.route;
        const label = ans?.type === 'choice' && names.includes(ans.choice) ? ans.choice : names[0];
        const top = ans?.type === 'choice' ? (ans.probabilities[label] ?? 0) : 0;
        const threshold = ctx.node.config.threshold ?? DEFAULT_THRESHOLD;
        ctx.choose(options.filter((o) => o.label === label).map((o) => o.id));
        ctx.progress(`Route: ${label}${top < threshold ? ` (only ${Math.round(top * 100)}% sure)` : ''}`, { model: r.model, ms: r.ms, answers: [toView('route', ans ?? { type: 'refusal' }, spec)], threshold, route: label });
        return passOn;
      }
      const list = options.map((o, i) => `${i + 1}. ${o.label}`).join('\n');
      ctx.progress('Choosing a route…');
      const reply = await ctx.callModel(
        withSystem(
          (ctx.node.config.system && fill(ctx.node.config.system, ctx)) ||
            'You route questions. Pick the single best option for the question. Reply with only the number of that option, nothing else.',
          `Question: ${ctx.question}${context(ctx.inputs)}\n\nOptions:\n${list}\n\nWhich option number?`,
        ),
      );
      // The first number in the reply that names an option; anything unclear goes to the first option.
      const n = [...reply.matchAll(/\d+/g)].map((m) => Number(m[0])).find((x) => x >= 1 && x <= options.length) ?? 1;
      const pick = options[n - 1];
      ctx.choose([pick.id]);
      ctx.progress(`Route: ${pick.label}`);
      return passOn;
    },
  },

  // H14.5: if the text coming in contains (or doesn't contain) something → the "yes" branch, else "no".
  condition: {
    usesModel: false,
    check: (c) => (!c.conditionText?.trim() ? 'Condition: say what to look for' : undefined),
    async execute(ctx) {
      const input = ctx.inputs.map((i) => i.text).join('\n');
      const want = fill(ctx.node.config.conditionText ?? '', ctx, input).trim();
      const rx = /^\/(.+)\/([a-z]*)$/.exec(want);
      let hit: boolean;
      if (rx) {
        try {
          hit = new RegExp(rx[1], rx[2].includes('i') ? rx[2] : `${rx[2]}i`).test(input);
        } catch {
          throw new Error(`Condition: "${want}" is not a valid pattern`);
        }
      } else hit = input.toLowerCase().includes(want.toLowerCase());
      if (ctx.node.config.conditionNot) hit = !hit;
      const yes = ctx.outgoing.filter((o) => /^(yes|true|then|ja)\b/i.test(o.label));
      const no = ctx.outgoing.filter((o) => /^(no|false|else|otherwise|nee)\b/i.test(o.label));
      // Without names: the first branch is yes, the second no.
      const yesIds = (yes.length ? yes : ctx.outgoing.slice(0, 1)).map((o) => o.id);
      const noIds = (no.length ? no : ctx.outgoing.slice(1, 2)).map((o) => o.id);
      ctx.choose(hit ? yesIds : noIds);
      ctx.progress(hit ? 'Yes' : 'No');
      return input;
    },
  },

  debate: {
    usesModel: false,
    minModels: 2,
    async execute(ctx) {
      const models = ctx.node.config.models!;
      const rounds = Math.max(1, Math.min(4, ctx.node.config.rounds ?? 2));
      const material = context(ctx.inputs);
      let latest: string[] = [];
      for (let r = 1; r <= rounds; r++) {
        const next: string[] = [];
        for (let i = 0; i < models.length; i++) {
          ctx.progress(`Round ${r} of ${rounds} · ${modelName(models[i])}`);
          const others = latest
            .map((a, j) => (j === i ? '' : `### ${modelName(models[j])}\n${a}`))
            .filter(Boolean)
            .join('\n\n');
          const user =
            r === 1
              ? `Question: ${ctx.question}${material}\n\nGive your answer.`
              : `Question: ${ctx.question}${material}\n\nYour previous answer:\n${latest[i]}\n\nThe other participants answered:\n\n${others}\n\n` +
                'Point out what they got wrong or missed in one or two lines, then give your improved final answer.';
          next.push(await ctx.callModel(withSystem(ctx.node.config.system ?? 'You take part in a debate between AI models. Be concise and correct.', user), models[i]));
        }
        latest = next;
      }
      return latest.map((a, i) => `### ${modelName(models[i])} (after ${rounds} round${rounds > 1 ? 's' : ''})\n${a}`).join('\n\n');
    },
  },

  vote: {
    usesModel: false,
    minModels: 1,
    modelOptional: (c) => !!c.jevScore,
    async execute(ctx) {
      const candidates = answers(ctx.inputs);
      if (candidates.length === 0) throw new Error('Vote needs answers wired into it');
      if (candidates.length === 1) return candidates[0].text;
      const voters = (ctx.node.config.models ?? []).filter((m) => m?.providerId && m.model);
      // Jev scoring: without voters the best score wins; with voters it breaks ties.
      const jev = ctx.node.config.jevScore ? await jevRank(ctx, candidates) : undefined;
      if (jev && !voters.length) {
        ctx.pickWinner?.(jev[0].input.nodeId, candidates.map((c) => c.nodeId));
        ctx.progress(`Winner: ${jev[0].input.label} · Jev ${jev[0].score.toFixed(2)}/${QUALITY_LEVELS.length - 1}`);
        return jev[0].input.text;
      }
      const body = candidates.map((c, i) => `### Answer ${letter(i)}\n${c.text}`).join('\n\n');
      const tally = new Array(candidates.length).fill(0);
      const letters = candidates.map((_, i) => letter(i));
      const allowed = `${letters.slice(0, -1).join(', ')} or ${letters.at(-1)}`;
      // The vote: one of the allowed letters, or nothing (anything else is not a vote).
      const read = (reply: string) => {
        const pick = reply.trim().toUpperCase().match(/\b([A-Z])\b/)?.[1] ?? reply.trim().toUpperCase()[0];
        const idx = pick ? pick.charCodeAt(0) - 65 : -1;
        return idx >= 0 && idx < candidates.length ? idx : -1;
      };
      let counted = 0;
      for (const v of voters) {
        ctx.progress(`${modelName(v)} is voting…`);
        const ask = `Question: ${ctx.question}\n\n${body}\n\nThere are exactly ${candidates.length} answers: ${allowed}. Which is best? Reply with only one letter: ${allowed}.`;
        const system = 'You compare answers and vote for the best one. Reply with only the letter of the best answer.';
        let idx = read(await ctx.callModel(withSystem(system, ask), v));
        // One stricter try when the reply is not one of the allowed letters.
        if (idx < 0) idx = read(await ctx.callModel(withSystem(system, `${ask}\n\nOnly ${allowed} are valid. One letter, nothing else.`), v));
        if (idx >= 0) {
          tally[idx]++;
          counted++;
        }
      }
      const most = Math.max(...tally);
      const jevScore = (i: number) => jev?.find((r) => r.input.nodeId === candidates[i].nodeId)?.score ?? 0;
      const best = tally.map((t, i) => i).filter((i) => tally[i] === most).sort((a, b) => jevScore(b) - jevScore(a))[0];
      if (counted) ctx.pickWinner?.(candidates[best].nodeId, candidates.map((c) => c.nodeId));
      const score = tally.map((t, i) => `${letter(i)} ${t}`).join(', ');
      ctx.progress(counted ? `Winner: ${candidates[best].label} · ${score}` : `No valid votes — passed on ${candidates[best].label}`);
      return candidates[best].text;
    },
  },

  decide: DECIDE_NODE,

  // ---- Data ----

  template: {
    usesModel: false,
    async execute(ctx) {
      // raw: the inputs exactly as they are, without "### label" headers (a path, JSON) — H14.7.
      const ins = ctx.node.config.raw ? answers(ctx.inputs).map((i) => i.text).join('\n') : labelled(answers(ctx.inputs));
      return fill(ctx.node.config.prompt ?? (ctx.node.config.raw ? '{{inputs}}' : '{{question}}\n\n{{inputs}}'), ctx, ins).trim();
    },
  },

  file: {
    usesModel: false,
    async execute(ctx) {
      const text = ctx.node.config.text?.trim();
      if (!text) throw new Error('No file loaded in this block');
      return text;
    },
  },

  search: {
    usesModel: false,
    async execute(ctx) {
      if (!ctx.services.search) throw new Error('Web search is not available here');
      // Search for what an earlier block wrote (e.g. a model turning the question into search words), else the question.
      const prev = answers(ctx.inputs);
      const last = prev.length ? prev[prev.length - 1].text : ctx.question;
      const c = ctx.node.config;
      if (c.searchFor === 'pictures') return pictureSearch(ctx, last);
      // A list of things to look up (a plan's "research"): each one is searched, at most 5.
      const queries = c.searchList ? researchList(last).slice(0, 5) : [last.slice(0, 300)];
      if (!queries.length) {
        ctx.progress('Nothing to look up');
        return 'Nothing needed to be looked up.';
      }
      const parts: string[] = [];
      for (const query of queries) {
        ctx.progress(`Searching${c.source ? ` ${c.source}` : ''}: ${query.slice(0, 60)}`);
        // One more try after a moment: a search site that drops one request ("fetch failed") shouldn't stop the run.
        const results = await ctx.services.search(query, { source: c.source, count: c.count ?? 5 }).catch(async (err: Error) => {
          await new Promise((r) => setTimeout(r, 1500));
          if (ctx.signal?.aborted) throw err;
          return ctx.services.search!(query, { source: c.source, count: c.count ?? 5 });
        });
        if (!results.length) {
          parts.push(`## ${query}\nNo search results.`);
          continue;
        }
        let text = results.map((r, i) => `${i + 1}. ${r.title}\n${r.text}\n${r.url}`).join('\n\n');
        // The first pages themselves, for real documentation and examples instead of snippets only.
        const read = Math.max(0, Math.min(3, c.readPages ?? 0));
        if (read && ctx.services.readPage) {
          const best = results.slice(0, read);
          ctx.progress(`Reading ${best.map((r) => r.url.replace(/^https?:\/\//, '').slice(0, 60)).join(', ')}`);
          // Side by side, and of a long page the parts about the search (R276).
          const pages = await Promise.all(best.map((r) => ctx.services.readPage!(r.url, undefined, query).catch((err: Error) => `(could not read it: ${err.message})`)));
          best.forEach((r, i) => (text += `\n\n### Page: ${r.title}\n${r.url}\n${pages[i]}`));
        }
        parts.push(queries.length > 1 ? `## ${query}\n${text}` : text);
      }
      ctx.progress(`Looked up ${queries.length} thing${queries.length === 1 ? '' : 's'}`);
      return parts.join('\n\n');
    },
  },

  save: {
    usesModel: false,
    async execute(ctx) {
      if (!ctx.services.saveFile) throw new Error('Saving files is not available here');
      const prev = answers(ctx.inputs);
      const text = prev.length ? prev.map((p) => p.text).join('\n\n') : ctx.question;
      let format = ctx.node.config.format ?? 'auto';
      const html = fenced(text, ['html', 'htm']) ?? (/^\s*(<!doctype html|<html)/i.test(text) ? text.trim() : undefined);
      if (format === 'auto') format = html ? 'html' : 'md';
      // What goes in the file: the code from the answer for code formats, the whole answer otherwise.
      let body = text;
      let ext: string = format;
      if (format === 'html') body = html ?? fenced(text) ?? text;
      if (format === 'json') body = fenced(text, ['json', '']) ?? text;
      if (format === 'csv') body = fenced(text, ['csv', '']) ?? text;
      if (format === 'code') {
        const m = text.match(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/);
        body = m ? m[2].trim() : text;
        const lang = (m?.[1] ?? '').toLowerCase();
        const exts: Record<string, string> = { python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', bash: 'sh', sh: 'sh', shell: 'sh', css: 'css', sql: 'sql', go: 'go', rust: 'rs', java: 'java', c: 'c', cpp: 'cpp', 'c++': 'cpp', json: 'json', yaml: 'yml', yml: 'yml' };
        ext = exts[lang] ?? 'txt';
      }
      // Var values in a file name can't add folders.
      const safeVars = Object.fromEntries(Object.entries(ctx.vars ?? {}).map(([k, v]) => [k, v.replace(/[\\/]+|\.\.+/g, '-').slice(0, 80)]));
      const name = fill((ctx.node.config.fileName || `${slug(ctx.question)}-{{date}}`).replaceAll('{{date}}', stamp()), { question: slug(ctx.question), vars: safeVars });
      const file = ctx.services.saveFile(`outputs/${name.replace(/\.[a-z0-9]{1,5}$/i, '')}.${ext}`, body);
      ctx.attach(file);
      ctx.progress(`Saved ${file.path}`);
      return text;
    },
  },

  image: {
    usesModel: true,
    async execute(ctx) {
      // What to draw: a prompt template, else what the block before wrote (e.g. a model writing a prompt), else the question.
      const prev = answers(ctx.inputs);
      const prompt = ctx.node.config.prompt
        ? fill(ctx.node.config.prompt, ctx, prev.map((p) => p.text).join('\n\n'))
        : prev.length
          ? prev[prev.length - 1].text
          : ctx.question;
      const files = await ctx.generateImage(prompt.slice(0, 2000));
      return files.map((f) => `![image](hm-file:${f.path})`).join('\n') + `\n\nPrompt: ${prompt.slice(0, 500)}`;
    },
  },

  memory: {
    usesModel: false,
    async execute(ctx) {
      const mem = ctx.services.memory;
      if (!mem) throw new Error('Memory is not available here');
      const key = memoryKey(ctx.node.config.key, ctx);
      if (ctx.node.config.mode === 'save') {
        const prev = answers(ctx.inputs);
        const text = prev.length ? prev.map((p) => p.text).join('\n\n') : ctx.question;
        mem.save(key, `Q: ${ctx.question}\nA: ${text}`);
        ctx.progress(`Saved to "${key}"`);
        return text;
      }
      const limit = Math.max(1, Math.min(50, ctx.node.config.limit ?? 5));
      if (ctx.node.config.mode === 'search') {
        if (!mem.search) throw new Error('Memory search is not available here');
        // What to look up: the query template (e.g. {{vars.actions}}), else what the block before wrote, else the question.
        const prev = answers(ctx.inputs);
        const query = (ctx.node.config.query ? fill(ctx.node.config.query, ctx, labelled(prev)) : prev.length ? prev[prev.length - 1].text : ctx.question).trim().slice(0, 2000);
        if (!query) throw new Error('Nothing to search for: the query is empty');
        const hits = mem.search(key, query, limit);
        ctx.progress(hits.length ? `Found ${hits.length} in "${key}"` : `No match in "${key}"`);
        return hits.length ? `Found in memory (${key}) for "${query.slice(0, 80)}":\n\n${hits.map((h) => h.text).join('\n\n---\n\n')}` : `(nothing in "${key}" matches "${query.slice(0, 80)}")`;
      }
      const items = mem.recall(key, limit);
      ctx.progress(items.length ? `Recalled ${items.length} from "${key}"` : `Nothing in "${key}" yet`);
      return items.length ? `Remembered from earlier (${key}):\n\n${items.map((m) => `[${m.at}]\n${m.text}`).join('\n\n')}` : '(nothing remembered yet)';
    },
  },

  // ---- Memory as MD files (H11) ----
  readMemory: {
    usesModel: false,
    async execute(ctx) {
      const svc = ctx.services.memoryFiles;
      if (!svc) throw new Error('Memory files are not available here');
      const guest = !!ctx.node.config.memoryGuest;
      const input = ctx.inputs.map((i) => i.text).join('\n');
      const spec = ctx.node.config.memoryPaths ? fill(ctx.node.config.memoryPaths, ctx, input) : input;
      const folder = ctx.node.config.memoryList?.trim().replace(/^\/+/, '');
      if (folder) {
        const prefix = folder.endsWith('/') ? folder : `${folder}/`;
        const found = svc.tree(guest).filter((f) => f.path.startsWith(prefix) && f.title).map((f) => f.path);
        ctx.progress(`${found.length} file${found.length === 1 ? '' : 's'} in ${prefix}`);
        return found.join('\n') || 'none';
      }
      const paths = memoryPathList(spec).slice(0, 8);
      const parts: string[] = [];
      if (ctx.node.config.memoryIndex) {
        const idx = svc.read(['index.md'], guest)[0]?.content;
        // The archive (old and deleted notes) stays out of the list a model picks from (H14.1).
        const list = svc.tree(guest).filter((f) => !f.path.startsWith('archive/')).map((f) => `- ${f.path}${f.title ? ` — ${f.title}` : ''}`).join('\n');
        parts.push(`Memory index:\n${idx?.trim() || '(no index yet)'}\n\nAll memory files:\n${list || '(none yet)'}`);
      }
      if (paths.length) {
        const files = svc.read(paths, guest);
        for (const f of files) parts.push(f.content !== undefined ? `File ${f.path}:\n${f.content.trim()}` : `File ${f.path}: (not found)`);
      }
      ctx.progress(paths.length ? `Read ${paths.length} memory file${paths.length === 1 ? '' : 's'}` : ctx.node.config.memoryIndex ? 'Read the memory index' : 'No memory paths given');
      return parts.join('\n\n---\n\n') || '(no memory read)';
    },
  },
  writeMemory: {
    usesModel: false,
    async execute(ctx) {
      const svc = ctx.services.memoryFiles;
      if (!svc) throw new Error('Memory files are not available here');
      const guest = !!ctx.node.config.memoryGuest;
      const by = (ctx.node.config.memoryBy ? fill(ctx.node.config.memoryBy, ctx, '') : '').trim() || 'owner';
      const input = ctx.inputs.map((i) => i.text).join('\n').trim();
      const mode = ctx.node.config.memoryMode ?? 'replace';
      // H14.6: the input may say what to do as JSON: {"from","to"} moves, {"path","delete":true} deletes.
      let j: { from?: string; to?: string; path?: string; text?: string; delete?: boolean } | undefined;
      try {
        const parsed = JSON.parse(fenced(input, ['json', '']) ?? input) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) j = parsed as typeof j;
      } catch {}
      if (mode === 'delete' || j?.delete === true) {
        const path = (j?.path ?? fill(ctx.node.config.memoryPath ?? '', ctx, input)).trim();
        if (!path) throw new Error('writeMemory (delete) needs a path: in the block, or {"path","delete":true} from the block before it');
        if (!svc.remove) throw new Error('Deleting memory files is not available here');
        svc.remove(path, guest);
        ctx.progress(`Moved ${path} to archive/deleted`);
        return `Deleted ${path} (kept in archive/deleted)`;
      }
      if (mode === 'move' || (typeof j?.from === 'string' && typeof j?.to === 'string')) {
        const from = (typeof j?.from === 'string' ? j.from : fill(ctx.node.config.memoryPath ?? '', ctx, input)).trim();
        const to = (typeof j?.to === 'string' ? j.to : fill(ctx.node.config.memoryTo ?? '', ctx, input)).trim();
        if (!from || !to) throw new Error('writeMemory (move) needs memoryPath (from) and memoryTo (to), or {"from","to"} from the block before it');
        svc.move(from, to, by, guest);
        ctx.progress(`Moved ${from} → ${to}`);
        return `Moved ${from} → ${to}`;
      }
      // The path and text come from the block config, or from the input as JSON {"path","text"} (a model can write that).
      // memoryPath may use {{inputs}} (a path written by the block before, H14.6).
      let path = fill(ctx.node.config.memoryPath ?? '', ctx, input).trim();
      let text = input;
      if (!path && j && typeof j.path === 'string') {
        path = j.path.trim();
        if (typeof j.text === 'string') text = j.text;
      }
      if (!path) throw new Error('writeMemory needs a path (in the block, or as JSON {"path","text"} from the block before it)');
      svc.write(path, text, { mode: mode === 'append' ? 'append' : 'replace', by, guest });
      ctx.progress(`${mode === 'append' ? 'Appended to' : 'Wrote'} ${path}`);
      return `${mode === 'append' ? 'Appended to' : 'Wrote'} ${path} (${text.length} characters, by ${by})`;
    },
  },

  // ---- Background work & responsiveness (H12) ----
  sayNow: {
    usesModel: false,
    async execute(ctx) {
      const input = ctx.inputs.map((i) => i.text).join('\n');
      // H14.4: no "### label" headers (a Router or Template puts them in front), and nothing for empty or "-".
      const text = stripHeaders(ctx.node.config.prompt ? fill(ctx.node.config.prompt, ctx, input) : input).trim();
      if (text && !/^[-–—.\s]*$/.test(text)) ctx.say?.(text);
      ctx.progress(text ? `Said: ${text.slice(0, 60)}` : 'Nothing to say');
      // Pass what came in through unchanged, so the chain continues.
      return input.trim() || text;
    },
  },
  runWorkflow: {
    usesModel: false,
    check: jobLimitProblem,
    async execute(ctx) {
      const svc = ctx.services.runCanvas;
      if (!svc) throw new Error('Starting another workflow is not available here');
      const canvas = fill(ctx.node.config.canvas ?? '', ctx, '').trim();
      if (!canvas) throw new Error('runWorkflow: choose a canvas to run');
      const input = ctx.inputs.map((i) => i.text).join('\n');
      const question = (ctx.node.config.prompt ? fill(ctx.node.config.prompt, ctx, input) : input || ctx.question).trim();
      const title = ctx.node.config.jobTitle ? fill(ctx.node.config.jobTitle, ctx, '').trim() : undefined;
      const character = ctx.node.config.jobCharacter ? fill(ctx.node.config.jobCharacter, ctx, '').trim() : undefined;
      const r = await svc({ canvas, question, priority: ctx.node.config.jobPriority, title, character, timeLimitMin: ctx.node.config.jobTimeLimitMin });
      ctx.progress(`Started "${r.title}" as a background job`);
      return `Started background job ${r.jobId}: ${r.title}.`;
    },
  },

  // H6: run another saved workflow inline (not as a background job) and bring its answer back into this run.
  callWorkflow: {
    usesModel: false,
    async execute(ctx) {
      const svc = ctx.services.callCanvas;
      if (!svc) throw new Error('Calling another workflow is not available here');
      const canvas = fill(ctx.node.config.canvas ?? '', ctx, '').trim();
      if (!canvas) throw new Error('Call workflow: choose a workflow to run');
      const prev = answers(ctx.inputs);
      const input = prev.length ? prev.map((p) => p.text).join('\n\n') : '';
      // The question passed to the called workflow: its own prompt template, else the text wired in, else this question.
      const question = (ctx.node.config.prompt ? fill(ctx.node.config.prompt, ctx, labelled(prev)) : input || ctx.question).trim();
      ctx.progress(`Calling workflow "${canvas}"…`);
      const r = await svc({ canvas, question, vars: ctx.vars, signal: ctx.signal });
      if (r.status === 'error' || r.status === 'stopped') throw new Error(`Called workflow "${r.canvas}" ${r.status}${r.answer ? `: ${r.answer}` : ''}`);
      ctx.progress(r.status === 'done' ? `"${r.canvas}" answered` : `"${r.canvas}" ${r.status}`);
      return r.answer || `(workflow "${r.canvas}" gave no answer)`;
    },
  },

  // ---- Action ----
  ...ACTION_NODES,

  // ---- Train ----
  ...TRAINING_NODES,

  // ---- Projects ----
  ...PROJECT_NODES,
  ...AGENT_NODES,
  agent: AGENT_NODE,

  // ---- Research ----
  ...RESEARCH_NODES,

  // ---- Voice ----
  ...VOICE_NODES,
  ...PICTURE_NODES,

  // ---- Skills ----
  skill: SKILL_NODE,
};
