import type { ModelInfo } from '@hivemind/shared';
import { readLines } from './lines.js';
import { callStarted, moveSettled } from '../services/gpuWatcher.js';
import { cpuNote, laneWithRoom, movedNote, retryOnGpu, sleepFor, type Lane } from '../services/gpuFallback.js';
import { clearFellToCpu, currentGpuClass, currentGpuLabel, makeRoom, noteFellToCpu, releaseIdleVoice } from '../services/gpuPriority.js';
import { gpuLabel, routerStatus } from '../services/routerStatus.js';
import { biggerBudget, thinkSplitter } from './think.js';
import { checkResponse, foldSystem, ollamaMessages, ProviderError, type ChatRequest, type LoadedModel, type ProviderAdapter, type PullProgress, type ProviderConfig, type StreamChunk } from './types.js';
import { gpuPinFor, modelUse, noteUse } from '../services/modelUse.js';

/**
 * The name a pulled model has on the Ollama server: "ollama.com/user/model" (as written on ollama.com, or by
 * another app such as DungeonMind) is stored as "user/model", so the prefix would give "model not found".
 */

/** HiveMind's always-loaded CPU desk models (hivemind-desk-cpu, hivemind-desk-unlocked): one context size and keep-alive for every call. */
export const DESK_NUM_CTX = 131072;
export const DESK_KEEP_ALIVE = '8760h';
/** R108: the X-Ollama-Route header when the Model test pinned this model to one GPU of an ollama-gpu-router server. */
const pinHeader = (model: string): Record<string, string> => {
  const r = gpuPinFor(localName(model));
  return r ? { 'X-Ollama-Route': r } : {};
};
export const isDeskModel = (model: string) => /^hivemind-desk-[a-z0-9._-]+(:latest)?$/i.test(model);
/** hivebot-desk is the same model file as the desk models. Ollama keeps one runner per file, so on the CPU Ollama it
 * must ask for the same context size, or it and hivemind-desk-cpu push each other out on every call. */
/** Models whose chat template refuses our system message ("System message must be at the beginning"): folded right away. */
const foldsSystem = new Set<string>();
/** Servers that could not use a JSON schema as `format`: they get plain "json". */
const noSchema = new Set<string>();
const sharesDeskRunner = (model: string, cpuOnly?: boolean) => !!cpuOnly && /^hivebot-desk(:latest)?$/i.test(model);

export const localName = (model: string) => model.trim().replace(/^(?:https?:\/\/)?(?:www\.)?(?:ollama\.com|registry\.ollama\.ai)\//i, '');

export function ollamaAdapter(cfg: ProviderConfig): ProviderAdapter {
  const base = cfg.baseUrl.replace(/\/+$/, '');
  const a = ollamaAdapterRaw(cfg, base);
  const inner = a.stream.bind(a);
  // R92: every call is counted as in flight (the GPU watcher never reloads a model while a call to it runs); a move to
  // the GPU that is under way finishes first, and its note shows once in the next call.
  a.stream = async function* (req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
    const model = localName(req.model);
    const done = callStarted(base, model, req.keepAlive);
    try {
      const moved = await moveSettled(base, model);
      if (moved) yield { type: 'note', text: moved };
      yield* inner(req, signal);
    } finally {
      done();
    }
  };
  return a;
}

function ollamaAdapterRaw(cfg: ProviderConfig, base: string): ProviderAdapter {
  return {
    async listModels(): Promise<ModelInfo[]> {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(20_000) });
      await checkResponse(res, 'Ollama /api/tags');
      const data = (await res.json()) as {
        models?: { name: string; size?: number; modified_at?: string; capabilities?: string[]; details?: { parameter_size?: string; quantization_level?: string; family?: string } }[];
      };
      // Decision models can't chat: they are listed under the Ollama decision models provider.
      // The desk models run on the CPU only: a GPU Ollama sharing the model folder doesn't offer them.
      const cpuSide = cfg.cpuModels && new Set(cfg.cpuModels);
      return (data.models ?? [])
        .filter((m) => !m.capabilities?.includes('decision') && (cfg.cpuOnly || !isDeskModel(m.name)) && (!cpuSide || isDeskModel(m.name) || cpuSide.has(m.name)))
        .map((m) => ({
        providerId: cfg.id,
        model: m.name,
        // A CPU model says so everywhere it is listed: it is slow next to the GPU.
        name: `${m.details?.parameter_size ? `${m.name} (${m.details.parameter_size})` : m.name}${cfg.cpuOnly ? ' · CPU only' : ''}`,
        free: true,
        sizeBytes: m.size,
        quant: m.details?.quantization_level,
        modifiedAt: m.modified_at,
        ...(m.capabilities && { vision: m.capabilities.includes('vision'), tools: m.capabilities.includes('tools') }),
        ...(m.details?.family && { family: m.details.family }),
      }));
    },

    async *pull(model: string, signal: AbortSignal): AsyncIterable<PullProgress> {
      const res = await fetch(`${base}/api/pull`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: true }),
      });
      await checkResponse(res, `Ollama pull ${model}`);
      for await (const line of readLines(res.body!)) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { status?: string; digest?: string; total?: number; completed?: number; error?: string };
        if (msg.error) throw new ProviderError(`Ollama pull ${model}: ${msg.error}`);
        yield { status: msg.status ?? '', total: msg.total, completed: msg.completed, ...(msg.digest && { digest: msg.digest }) };
      }
    },

    // R69: memory search vectors. num_gpu 0: the embedding model runs on the CPU, so it never pushes the chat model
    // or ComfyUI off the GPU.
    async embed(model: string, input: string[], signal?: AbortSignal): Promise<number[][]> {
      const res = await fetch(`${base}/api/embed`, {
        method: 'POST',
        signal: signal ?? AbortSignal.timeout(120_000),
        headers: { 'content-type': 'application/json', ...pinHeader(model) },
        body: JSON.stringify({ model: localName(model), input, truncate: true, keep_alive: '30m', options: { num_gpu: 0 } }),
      });
      await checkResponse(res, `Ollama embed ${model}`);
      noteUse(base, localName(model), !modelUse(base, localName(model)));
      const data = (await res.json()) as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== input.length) throw new ProviderError(`Ollama embed ${model}: no embeddings came back (is it an embedding model?)`);
      return data.embeddings;
    },

    async modelInfo(model: string) {
      const r = await fetch(`${base}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: localName(model) }), signal: AbortSignal.timeout(5000) });
      return r.ok ? ((await r.json()) as { model_info?: Record<string, unknown> }).model_info : undefined;
    },

    async warm(model: string, keep: string, numCtx?: number) {
      if (isDeskModel(localName(model))) (keep = DESK_KEEP_ALIVE), (numCtx = DESK_NUM_CTX);
      else if (sharesDeskRunner(localName(model), cfg.cpuOnly)) numCtx = DESK_NUM_CTX;
      const res = await fetch(`${base}/api/generate`, {
        method: 'POST',
        signal: AbortSignal.timeout(300_000),
        headers: { 'content-type': 'application/json', ...pinHeader(model) },
        // The same context size (and CPU setting) the calls will use, or Ollama loads the model a second time.
        body: JSON.stringify({ model, prompt: '', keep_alive: keepAlive(keep) ?? '30m', options: { ...(numCtx && { num_ctx: numCtx }), ...(cfg.cpuOnly && { num_gpu: 0 }) } }),
      });
      await checkResponse(res, `Ollama load ${model}`);
      noteUse(base, localName(model), true);
    },

    async freeMemory(): Promise<void> {
      // The desk models stay loaded for good (they run on the CPU and plan every chat turn).
      for (const m of await this.loaded!()) if (!isDeskModel(localName(m.model))) await this.unload!(m.model);
    },

    async remove(model: string): Promise<void> {
      const res = await fetch(`${base}/api/delete`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(60_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model }),
      });
      await checkResponse(res, `Ollama delete ${model}`);
    },

    async loaded(): Promise<LoadedModel[]> {
      const res = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(20_000) });
      await checkResponse(res, 'Ollama /api/ps');
      const data = (await res.json()) as { models?: { name: string; size?: number; size_vram?: number; expires_at?: string; context_length?: number }[] };
      return (data.models ?? []).map((m) => ({ model: m.name, sizeBytes: m.size ?? 0, vramBytes: m.size_vram ?? 0, expiresAt: m.expires_at, ...(m.context_length && { contextLength: m.context_length }) }));
    },

    async unload(model: string): Promise<void> {
      // keep_alive 0 tells Ollama to drop the model from RAM/VRAM right away.
      const res = await fetch(`${base}/api/generate`, {
        method: 'POST',
        signal: AbortSignal.timeout(60_000),
        // A model pinned to one card leaves that card only: the same model may be measured on another one.
        headers: { 'content-type': 'application/json', ...pinHeader(model) },
        body: JSON.stringify({ model, keep_alive: 0 }),
      });
      await checkResponse(res, `Ollama unload ${model}`);
    },

    async *stream(req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamChunk> {
      const model = localName(req.model);
      // The desk models stay loaded on the CPU at their one context size: every caller (/v1, chat, canvases) gets the same,
      // or Ollama reloads them (and a call without keep_alive would cut their keep-alive to 5 minutes).
      if (isDeskModel(model)) req = { ...req, numCtx: DESK_NUM_CTX, keepAlive: DESK_KEEP_ALIVE };
      else if (sharesDeskRunner(model, cfg.cpuOnly)) req = { ...req, numCtx: DESK_NUM_CTX };
      // Tell the UI when the model still has to be loaded into VRAM.
      try {
        const ps = await fetch(`${base}/api/ps`, { signal });
        if (ps.ok) {
          const loaded = ((await ps.json()) as { models?: { name: string; context_length?: number }[] }).models ?? [];
          // hivebot-desk runs in the desk model's runner on the CPU Ollama: /api/ps lists only the desk model, so it was
          // "loading" on every step ("loaded and read the conversation in 28 s" many times a turn, 2026-12-11).
          const hit = loaded.find((m) => m.name === model) ?? (sharesDeskRunner(model, cfg.cpuOnly) ? loaded.find((m) => isDeskModel(m.name)) : undefined);
          // Loaded with another context size: Ollama loads it again for this call.
          // R220: the router keeps a copy with a bigger context for a smaller question: no load then.
          const ctxOf = hit?.context_length;
          const reload = !!hit && !!req.numCtx && !!ctxOf && (ctxOf < req.numCtx || (ctxOf > req.numCtx && !(await routerStatus(base, 60_000))));
          // R104: remember what loaded it (and what used it last) for the Loaded models list.
          noteUse(base, hit && isDeskModel(hit.name) && hit.name !== model ? hit.name : model, !hit || reload);
          yield hit && !reload ? { type: 'warm' } : { type: 'loading' };
        }
      } catch {}

      // H36.1: a GPU too full to load the model (ComfyUI holds it) → the same call once more on the CPU.
      // A desk model never goes on the GPU, also when an old block still names the GPU server.
      let cpu = !!cfg.cpuOnly || isDeskModel(model) || !!req.cpu;
      let numPredict = req.maxTokens;
      let sentMessages = foldsSystem.has(model) ? foldSystem(req.messages) : req.messages;
      // R188b: the card the call is pinned to (a router lane), and this try's own stop (a processor call that moves to a card).
      let route = req.route;
      let attempt = new AbortController();
      const chat = (messages: ChatRequest['messages']) =>
        fetch(`${base}/api/chat`, {
          method: 'POST',
          signal: AbortSignal.any([signal, attempt.signal]),
          headers: { 'content-type': 'application/json', ...(route ? { 'X-Ollama-Route': route } : pinHeader(model)) },
          body: JSON.stringify({
            model,
            messages: ollamaMessages(messages),
            stream: true,
            ...(req.json && { format: req.json === true || noSchema.has(base) ? 'json' : req.json }),
            ...(req.think !== undefined && !noThink.has(`${base}|${model}`) && { think: ollamaThink(req.think, model) }),
            ...(keepAlive(req.keepAlive) && { keep_alive: keepAlive(req.keepAlive) }),
            ...(req.tools?.length && { tools: req.tools }),
            options: {
              ...(req.temperature !== undefined && { temperature: req.temperature }),
              ...(req.seed !== undefined && { seed: req.seed }),
              ...(numPredict !== undefined && { num_predict: numPredict }),
              ...(req.numCtx !== undefined && { num_ctx: req.numCtx }),
              ...(req.topP !== undefined && { top_p: req.topP }),
              // R354: 1.5 is what Qwen advises against endless repeats (repeat_penalty stays 1); Ollama looks back only 64
              // tokens by itself, shorter than most loops.
              ...(req.breakLoop && { presence_penalty: 1.5, repeat_last_n: 1024 }),
              ...(req.stop !== undefined && { stop: Array.isArray(req.stop) ? req.stop : [req.stop] }),
              // gpuOnly (the picture checker): force EVERY layer onto the GPU. When ComfyUI held the GPU as the model
              // loaded, Ollama quietly leaves most layers on the CPU even after VRAM frees — so a 6GB checker that fits
              // the 16GB T4 ran ~⅔ on the CPU and took tens of minutes per picture. num_gpu 99 (capped to the model's
              // real layer count) keeps it fully on the GPU: a check is seconds, not 40 minutes. ComfyUI is freed first.
              ...(req.gpuOnly && !cpu && { num_gpu: 99 }),
              // CPU only: no layers on the GPU.
              ...(cpu && { num_gpu: 0 }),
            },
          }),
        });
      let res = await chat(sentMessages);
      // R188b: on the processor only because every card was full: watched, and moved to a card when one frees up.
      let cpuBecauseFull = false;
      let size: number | undefined;
      // gpuOnly (the picture checker): never silently on the CPU — the error goes up and the chat asks the user.
      if (!res.ok && !cpu && !req.gpuOnly) {
        const detail = await res.clone().text().catch(() => '');
        if (gpuFull(detail)) {
          // R188b: never straight to the processor: try the cards again (another card, room made, a short wait) first.
          const self = this;
          const r = await retryOnGpu(
            {
              chat: (lane) => ((route = lane ?? req.route), chat(sentMessages)),
              lanes: () => routerLanes(base, gpuPinFor(localName(model))),
              sizeBytes: async () => (size = await modelSize(base, model)),
              makeRoom: async () => {
                const card = { base, loaded: () => self.loaded!(), unload: (m: string) => self.unload!(m), pinned: (m: string) => isDeskModel(localName(m)) };
                const notes = await makeRoom(card, { model, ...(size && { bytes: size }) }, currentGpuClass(), currentGpuLabel(), { anyClass: true });
                const voice = size ? await releaseIdleVoice(size, model) : undefined;
                return voice ? [...notes, voice] : notes;
              },
              isFull: gpuFull,
              sleep: sleepFor,
              ...(retryWaits && { waits: retryWaits }),
            },
            signal,
          );
          for (const text of r.notes) yield { type: 'note', text };
          if (r.res) res = r.res;
          else if (!signal.aborted) {
            route = req.route;
            cpu = true;
            cpuBecauseFull = true;
            noteFellToCpu(base, model);
            gpuFullNote(model, cfg.id);
            yield { type: 'note', text: cpuNote(model) };
            res = await chat(req.messages);
          }
        }
      }
      if (!res.ok && typeof req.json === 'object' && !noSchema.has(base)) {
        // An old Ollama knows only format "json", and some schemas it cannot turn into a grammar: plain JSON then.
        const detail = await res.clone().text().catch(() => '');
        if (/\bformat\b|schema|grammar/i.test(detail)) {
          noSchema.add(base);
          res = await chat(sentMessages);
        }
      }
      if (res.status === 400 && req.think !== undefined && !noThink.has(`${base}|${model}`)) {
        // R303: a model that cannot think refuses the think field: once more without it, and never again for this model.
        const detail = await res.clone().text().catch(() => '');
        if (/does not support thinking/i.test(detail)) {
          noThink.add(`${base}|${model}`);
          res = await chat(sentMessages);
        }
      }
      if (!res.ok && req.messages.some((m) => m.role === 'system')) {
        // Some GGUF chat templates choke on system messages ("System message must be at the beginning").
        const detail = await res.clone().text().catch(() => '');
        if (/system/i.test(detail)) {
          foldsSystem.add(model);
          sentMessages = foldSystem(req.messages);
          res = await chat(sentMessages);
        }
      }
      if (res.status === 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (/not found/i.test(body.error ?? ''))
          throw new ProviderError(`Ollama has no model "${model}". Download it on the Models page, or pick an installed model in this block.`, 404);
        throw new ProviderError(`Ollama /api/chat answered HTTP 404 ${body.error ?? ''}`.trim(), 404);
      }
      if (res.status === 401) {
        // Ollama cloud models (ollama.com/...) need the Ollama server to be signed in to ollama.com.
        const body = (await res.json().catch(() => ({}))) as { signin_url?: string };
        throw new ProviderError(
          `${req.model} is an Ollama cloud model and the Ollama server is not signed in to ollama.com. ` +
            `Run "ollama signin" inside the Ollama container${body.signin_url ? ` or open ${body.signin_url}` : ''}, or pick a local model.`,
          401,
        );
      }
      await checkResponse(res, 'Ollama /api/chat');
      let toolIndex = 0;
      // "Thinking" models (qwen3-vl abliterated…) may ignore think: false: they think in the thinking field until
      // num_predict runs out, or write <think>…</think> into the answer. The second is split off as thinking;
      // for the first the same call goes once more with a bigger budget.
      let biggerTried = false;
      let inTokens = 0;
      let outTokens = 0;
      // R188b: something the user sees (answer text or a tool call) was sent: from then on a processor call is never restarted.
      let visible = false;
      let moveTo: Lane | undefined;
      let moveTried = false;
      const watch = cpuBecauseFull
        ? setInterval(() => {
            if (visible || moveTried || moveTo) return;
            void (async () => {
              const lane = laneWithRoom(await routerLanes(base, gpuPinFor(localName(model))), size ?? (await modelSize(base, model)));
              if (lane && !visible && !moveTried && !moveTo) {
                moveTo = lane;
                attempt.abort();
              }
            })().catch(() => {});
          }, cpuWatchMs)
        : undefined;
      try {
      for (;;) {
        const split = thinkSplitter();
        let answered = false;
        let thought = false;
        let tools = false;
        let last: { genMs?: number; loadMs?: number; readMs?: number; stopped?: boolean } | undefined;
        try {
        for await (const line of readLines(res.body!)) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as {
            message?: { content?: string; thinking?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[] };
            done?: boolean;
            error?: string;
            prompt_eval_count?: number;
            prompt_eval_duration?: number;
            eval_count?: number;
            eval_duration?: number;
            load_duration?: number;
            done_reason?: string;
          };
          if (msg.error) throw new Error(`Ollama: ${msg.error}`);
          if (msg.message?.thinking) {
            thought = true;
            yield { type: 'thinking', text: msg.message.thinking };
          }
          if (msg.message?.content) {
            for (const c of split.push(msg.message.content)) {
              if (c.type === 'thinking') thought = true;
              if (c.type === 'token' && c.text.trim()) answered = visible = true;
              yield c;
            }
          }
          // Ollama sends each tool call whole (arguments as an object): it gets an id here.
          for (const c of msg.message?.tool_calls ?? []) {
            tools = visible = true;
            const args = c.function?.arguments;
            yield { type: 'tool_call', index: toolIndex++, id: c.id || `call_${Math.random().toString(36).slice(2, 12)}`, name: c.function?.name ?? '', arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) };
          }
          if (msg.done) {
            inTokens += msg.prompt_eval_count ?? 0;
            outTokens += msg.eval_count ?? 0;
            last = {
              genMs: msg.eval_duration ? msg.eval_duration / 1e6 : undefined,
              loadMs: msg.load_duration ? msg.load_duration / 1e6 : undefined,
              readMs: msg.prompt_eval_duration ? msg.prompt_eval_duration / 1e6 : undefined,
              // num_predict reached: the answer was cut off at the token ceiling.
              stopped: msg.done_reason === 'length',
            };
            break;
          }
        }
        } catch (e) {
          // R188b: the processor call was stopped because a card has room now (nothing visible was sent): again on that card.
          if (!moveTo || signal.aborted || visible) throw e;
          const lane: Lane = moveTo;
          moveTo = undefined;
          moveTried = true;
          await unloadCpuCopy(base, model);
          clearFellToCpu(base, model);
          cpu = false;
          cpuBecauseFull = false;
          route = lane.uuid;
          attempt = new AbortController();
          yield { type: 'note', text: movedNote(model, lane.name) };
          res = await chat(sentMessages);
          await checkResponse(res, 'Ollama /api/chat');
          continue;
        }
        for (const c of split.flush()) {
          if (c.type === 'token') answered = true;
          yield c;
        }
        // Only when thinking was turned off: with thinking on, the engine asks again without it.
        const more = req.think === false && !answered && thought && !tools && !biggerTried && !signal.aborted ? biggerBudget(numPredict) : undefined;
        if (more) {
          biggerTried = true;
          numPredict = more;
          yield { type: 'note', text: `${model} only thought and gave no answer — asking once more with ${more} tokens` };
          res = await chat(sentMessages);
          await checkResponse(res, 'Ollama /api/chat');
          continue;
        }
        if (req.think === false && !answered && thought && !tools) yield { type: 'note', text: `${model} only thought and gave no answer${biggerTried ? `, also with ${numPredict} tokens` : ''}` };
        if (!last) return;
        yield {
          type: 'done',
          inputTokens: inTokens || undefined,
          outputTokens: outTokens || undefined,
          genMs: last.genMs,
          ...(last.readMs !== undefined && { readMs: last.readMs }),
          loadMs: last.loadMs,
          ...(last.stopped && { stopped: 'length' as const }),
          ...(biggerTried && { budget: numPredict }),
        };
        return;
      }
      } finally {
        if (watch) clearInterval(watch);
        // R188b: the processor copy goes at once, so the next call loads on a card (the router keeps a model where it was
        // asked for with num_gpu 0, and its idle mover leaves such models alone).
        if (cpuBecauseFull) void unloadCpuCopy(base, model).then(() => clearFellToCpu(base, model));
      }
    },
  };
}

/** A keep_alive Ollama accepts: "30s", "30m", "2h", "0" or "-1" (forever); anything else is left out. */
export function keepAlive(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t && /^(-1|0|\d{1,5}(s|m|h))$/.test(t) ? t : undefined;
}

/** Ollama's errors for a GPU too full to load a model (llama-server dies while it allocates). */
export const gpuFull = (text: string) => /cudaMalloc failed|out of memory|failed to allocate|llama-server process has terminated|unable to allocate CUDA/i.test(text);

/** H36.1: at most one line per model per hour on Problems ("…: GPU full, ran on the CPU 4×"). */
const gpuFullSeen = new Map<string, { n: number; at: number }>();
function gpuFullNote(model: string, provider: string) {
  const now = Date.now();
  const s = gpuFullSeen.get(model) ?? { n: 0, at: 0 };
  s.n++;
  if (now - s.at > 3_600_000) {
    // Loaded late: the adapter must not pull in the database when it is imported.
    void import('../errors.js').then(({ logError }) => logError({ source: 'provider', message: `${model} (${provider}): GPU full, ran on the CPU${s.n > 1 ? ` ${s.n}×` : ''}`, detail: 'Another app (ComfyUI?) held the GPU memory. HiveMind asked again with num_gpu 0.' }));
    s.at = now;
    s.n = 0;
  }
  gpuFullSeen.set(model, s);
}

/** R303: server|model pairs that refused the think field (until the next start). */
const noThink = new Set<string>();

/** Ollama's think field: true/false for most thinking models; gpt-oss takes a level (low/medium/high) instead. */
export function ollamaThink(think: boolean | 'high', model: string): boolean | string {
  if (/gpt-oss/i.test(model)) return think === false ? 'low' : think === 'high' ? 'high' : 'medium';
  return think !== false;
}

/** R188b: waits between the GPU tries after "out of memory", and how often a processor call looks for a free card (tests set them). */
let retryWaits: number[] | undefined;
let cpuWatchMs = 5000;
export function setGpuRetryTiming(o: { waits?: number[]; watchMs?: number }) {
  retryWaits = o.waits;
  cpuWatchMs = o.watchMs ?? 5000;
}

/** R188b: the router's graphics cards with their free memory; undefined for a plain Ollama. R307: a model pinned by the
 *  Model test stays on its card (`only`): the other one is testing another model. */
async function routerLanes(base: string, only?: string): Promise<Lane[] | undefined> {
  const st = await routerStatus(base, 2000).catch(() => null);
  if (!st) return undefined;
  return st.routes.filter((r) => !r.cpu && r.uuid && (!only || r.uuid === only)).map((r) => ({ uuid: r.uuid!, name: gpuLabel(r.name), ...(r.freeBytes !== undefined && { freeBytes: r.freeBytes }) }));
}

/** R188b: a model's file size from /api/tags (cached for a minute per server). */
const sizes = new Map<string, { at: number; sizes: Map<string, number> }>();
async function modelSize(base: string, model: string): Promise<number | undefined> {
  let c = sizes.get(base);
  if (!c || Date.now() - c.at > 60_000) {
    try {
      const res = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      const data = (await res.json()) as { models?: { name: string; size?: number }[] };
      c = { at: Date.now(), sizes: new Map((data.models ?? []).filter((m) => m.size).map((m) => [m.name, m.size!] as [string, number])) };
      sizes.set(base, c);
    } catch {
      return undefined;
    }
  }
  return c.sizes.get(model) ?? c.sizes.get(`${model}:latest`);
}

/** R188b: unloads the model's processor copy (on a router: its CPU route; on a plain Ollama: the model). */
async function unloadCpuCopy(base: string, model: string): Promise<void> {
  const router = !!(await routerStatus(base, 5000).catch(() => null));
  await fetch(`${base}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(router && { 'X-Ollama-Route': 'cpu' }) },
    body: JSON.stringify({ model, keep_alive: 0 }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
}
