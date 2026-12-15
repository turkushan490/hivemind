// The Uncensoring models tab's dropdown: which models on this server Heretic can take, under which new name, and
// whether they fit. Heretic needs the transformers (safetensors) model: for an Ollama model (a GGUF) the matching
// safetensors repo is looked up on Hugging Face — from a hf.co GGUF's base_model, or for an Ollama library name
// (qwen3.5:9b) in its publisher's repos (Qwen/Qwen3.5-9B) — and shown before anything starts.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const HERETIC_SUFFIX = '-heretic';

/** The new model's Ollama name: the same name with -heretic (qwen3.5:9b → qwen3.5:9b-heretic). */
export function hereticName(source: string): string {
  const clean = (s: string, max: number) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, max);
  const s = source.trim();
  // A Hugging Face GGUF in Ollama (hf.co/org/Repo-GGUF:Q4_K_M) or a repo (org/Repo): the repo's own name.
  const hf = /^(?:hf\.co\/|huggingface\.co\/)?[^/:]+\/([^/:]+)(?::.*)?$/i.exec(s);
  if (hf && s.includes('/')) return `${clean(hf[1].replace(/[-_.]gguf$/i, ''), 60 - HERETIC_SUFFIX.length)}${HERETIC_SUFFIX}`;
  const [name, tag] = s.split(':');
  if (!tag || tag === 'latest') return `${clean(name, 60 - HERETIC_SUFFIX.length)}${HERETIC_SUFFIX}`;
  return `${clean(name, 60)}:${clean(tag, 40 - HERETIC_SUFFIX.length)}${HERETIC_SUFFIX}`;
}

/** Bytes per weight of an Ollama quant, to guess the parameter count from the file size. */
function bytesPerParam(quant = ''): number {
  const q = quant.toUpperCase();
  if (/F32/.test(q)) return 4;
  if (/F16|BF16/.test(q)) return 2;
  if (/Q8/.test(q)) return 1.07;
  if (/Q6/.test(q)) return 0.82;
  if (/Q5/.test(q)) return 0.7;
  if (/Q3|IQ3/.test(q)) return 0.48;
  if (/Q2|IQ2|IQ1/.test(q)) return 0.36;
  return 0.6; // Q4 and unknown
}

/** "9.7B", "400M", "1T" → a number of parameters. */
function parseParams(s?: string): number | undefined {
  const m = /(\d+(?:\.\d+)?)\s*([kmbt])/i.exec(s ?? '');
  if (!m) return undefined;
  return Number(m[1]) * { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[m[2].toLowerCase() as 'k' | 'm' | 'b' | 't'];
}

/** The parameter count of a model: from the provider, else its tag (9b), else its file size and quant. */
export function paramsOf(m: { model: string; params?: string; sizeBytes?: number; quant?: string }): number | undefined {
  const fromProvider = parseParams(m.params);
  if (fromProvider) return fromProvider;
  const tag = m.model.split(':')[1] ?? '';
  const fromTag = /(?:^|[-_])(\d+(?:\.\d+)?[mb])(?:$|[-_])/i.exec(tag);
  if (fromTag) return parseParams(fromTag[1]);
  return m.sizeBytes ? m.sizeBytes / bytesPerParam(m.quant) : undefined;
}

export interface Hardware {
  /** GPU memory; 0 when there is no GPU. */
  vramBytes: number;
  /** RAM this container may use. */
  ramBytes: number;
  /** R100: the biggest single GPU (training runs on one GPU). */
  maxGpuBytes?: number;
}

export interface Fit {
  ok: boolean;
  /** Only fits when loaded in 4 bits. */
  fourBit: boolean;
  /** R99: 4-bit is possible at all (it must fit on the GPUs alone). */
  fourBitFits?: boolean;
  needGb: number;
  why?: string;
}

const gb = (b: number) => `${(b / 1e9).toFixed(b < 10e9 ? 1 : 0)} GB`;

/**
 * Whether Heretic can load the model: all weights in GPU memory + RAM together (no disk offload), in bfloat16 (2 bytes
 * a weight) or else in 4 bits (about 0.7). HiveMind itself and the system keep some RAM.
 */
export function fitFor(params: number | undefined, hw: Hardware): Fit {
  if (!params) return { ok: true, fourBit: false, needGb: 0, why: 'Size unknown: it may not fit' };
  const full = params * 2 + 2e9;
  // R99: 4-bit keeps the embeddings and the output layer unquantized (several GB on a big vocabulary).
  const four = params * 0.7 + 2.5e9;
  if (!hw.vramBytes) return { ok: false, fourBit: false, needGb: full / 1e9, why: 'No GPU found in this HiveMind: Heretic needs one' };
  // R99: 4-bit (bitsandbytes) must fit on the GPU(s) ALONE — Heretic can't put 4-bit layers in RAM ("Some modules are
  // dispatched on the CPU"). accelerate keeps a margin free on every GPU.
  const gpu = hw.vramBytes * 0.85;
  const room = hw.vramBytes + Math.max(0, hw.ramBytes - 4e9) * 0.85;
  if (full <= gpu) return { ok: true, fourBit: false, fourBitFits: true, needGb: full / 1e9 };
  if (four <= gpu) return { ok: true, fourBit: true, fourBitFits: true, needGb: four / 1e9, why: `Best in 4-bit: ${gb(full)} in full, ${gb(gpu)} usable on the GPU` };
  if (full <= room)
    return {
      ok: true,
      fourBit: false,
      fourBitFits: false,
      needGb: full / 1e9,
      why: `Too big for the GPU even in 4-bit (${gb(four)}, ${gb(gpu)} usable): it runs in full precision with most of it in RAM — very slow (days for 100 trials)`,
    };
  return { ok: false, fourBit: false, fourBitFits: false, needGb: four / 1e9, why: `Too big: needs about ${gb(full)} in GPU + RAM, this server has ${gb(hw.vramBytes)} GPU + ${gb(hw.ramBytes)} RAM` };
}

export interface TrainFit {
  ok: boolean;
  /** Load in 4 bits (QLoRA); false = 16-bit LoRA. */
  load4bit: boolean;
  needGb: number;
  /** Rough seconds per training step on this GPU. */
  secPerStep: number;
  why?: string;
}

/**
 * R100: whether a model can be trained here. Training (Unsloth) runs on ONE GPU and can't put layers in RAM:
 * 16-bit LoRA when it fits easily, else 4-bit QLoRA, else it needs a bigger GPU (shown, not hidden).
 */
export function trainFitFor(params: number | undefined, hw: Hardware): TrainFit {
  const gpu = (hw.maxGpuBytes ?? hw.vramBytes) * 0.9;
  if (!params) return { ok: true, load4bit: true, needGb: 0, secPerStep: 30, why: 'Size unknown: it may not fit the GPU' };
  const secPerStep = Math.max(5, Math.round((params / 1e9) * 5));
  if (!gpu) return { ok: false, load4bit: true, needGb: 0, secPerStep, why: 'No GPU found in this HiveMind: training needs one' };
  const full = params * 2 + 3e9;
  const four = params * 0.75 + 4e9;
  if (full <= gpu && params < 4e9) return { ok: true, load4bit: false, needGb: full / 1e9, secPerStep };
  if (four <= gpu) return { ok: true, load4bit: true, needGb: four / 1e9, secPerStep };
  return { ok: false, load4bit: true, needGb: four / 1e9, secPerStep, why: `Needs a bigger GPU: about ${gb(four)} for training in 4-bit, the biggest GPU here has ${gb(hw.maxGpuBytes ?? hw.vramBytes)}` };
}

/** Publishers of Ollama library models on Hugging Face, by the start of the Ollama name. */
const PUBLISHERS: [RegExp, string][] = [
  [/^qwen|^qwq/, 'Qwen'],
  [/^llama|^codellama/, 'meta-llama'],
  [/^gemma|^codegemma/, 'google'],
  [/^mistral|^mixtral|^ministral|^codestral|^devstral|^magistral/, 'mistralai'],
  [/^phi/, 'microsoft'],
  [/^deepseek/, 'deepseek-ai'],
  [/^granite/, 'ibm-granite'],
  [/^smollm/, 'HuggingFaceTB'],
  [/^olmo/, 'allenai'],
  [/^lfm/, 'LiquidAI'],
  [/^falcon/, 'tiiuae'],
  [/^glm/, 'zai-org'],
  [/^hermes/, 'NousResearch'],
  [/^exaone/, 'LGAI-EXAONE'],
  [/^gpt-oss/, 'openai'],
];

/** Only letters and digits, lower case: "Qwen3.5-9B" and "qwen3.5:9b" compare equal. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Repos that are not the plain transformers model (quantized copies, other formats, base models). */
const NOT_PLAIN = /gguf|awq|gptq|fp8|fp4|int4|int8|mlx|onnx|bnb|4bit|8bit|exl2|nvfp4|quant|[-_]base$|[-_]pt$|openvino|abliterat|uncensor|heretic/i;
const VARIANT = /[-_](?:instruct|it|chat|hf)(?=$|[-_])/i;

/** The best repo of a publisher for an Ollama library name, from the publisher's repo ids; undefined when none matches. */
export function matchRepo(ollamaModel: string, params: number | undefined, ids: string[]): string | undefined {
  const [name, tag = ''] = ollamaModel.toLowerCase().split(':');
  const sizeTag =
    /(?:^|[-_])(e?\d+(?:\.\d+)?[mb])(?:$|[-_])/i.exec(tag)?.[1] ?? (params ? (params >= 1e9 ? `${Math.round(params / 1e9)}b` : `${Math.round(params / 1e6)}m`) : undefined);
  if (!sizeTag) return undefined;
  const want = norm(name.split('/').pop()!);
  const size = norm(sizeTag);
  const hits: { id: string; rank: number }[] = [];
  for (const id of ids) {
    const repo = id.split('/').pop()!;
    if (NOT_PLAIN.test(repo)) continue;
    const parts = repo.split(/[-_]/);
    const i = parts.findIndex((p) => norm(p) === size);
    if (i < 0) continue;
    const rest = parts
      .filter((_, k) => k !== i)
      .filter((p) => !/^(instruct|it|chat|hf)$/i.test(p))
      .join('');
    if (norm(rest) !== want) continue;
    // Ollama's default tags are the chat (instruct) models: those first, then the plain name.
    hits.push({ id, rank: VARIANT.test(repo) ? 0 : 1 });
  }
  return hits.sort((a, b) => a.rank - b.rank || a.id.length - b.id.length)[0]?.id;
}

/** GET a Hugging Face API URL as JSON (tests pass a fake). */
export type HfGet = (url: string) => Promise<unknown>;

interface HfModel {
  id: string;
  gated?: false | string;
  safetensors?: { total?: number };
  siblings?: { rfilename: string }[];
  cardData?: { base_model?: string | string[] };
}

export interface Resolved {
  /** The safetensors repo Heretic downloads. */
  repo?: string;
  /** How it was found, for the page ("base model of hf.co/…", "Qwen's repo for qwen3.5:9b"). */
  via?: string;
  params?: number;
  gated?: boolean;
  why?: string;
}

const hasSafetensors = (m: HfModel) => !!m.safetensors?.total || !!m.siblings?.some((s) => /\.safetensors$/i.test(s.rfilename));

/** The safetensors repo for a model on this server: an Ollama name, a hf.co GGUF, or a Hugging Face repo id. */
export async function resolveSource(model: string, o: { params?: number; get: HfGet; allowUncensored?: boolean }): Promise<Resolved> {
  const info = async (repo: string) => (await o.get(`https://huggingface.co/api/models/${repo}`).catch(() => undefined)) as HfModel | undefined;
  const done = (m: HfModel, via: string): Resolved => ({ repo: m.id, via, params: m.safetensors?.total || o.params, gated: !!m.gated });
  const s = model.trim();

  // A hf.co GGUF in Ollama: its card names the model it was made from (base_model); follow it to safetensors.
  const hfco = /^(?:hf\.co|huggingface\.co)\/([^/:]+\/[^/:]+)/i.exec(s);
  const direct = !hfco && /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(s) ? s : undefined;
  const start = hfco ? hfco[1] : direct;
  if (start) {
    let repo = start;
    for (let hop = 0; hop < 3; hop++) {
      const m = await info(repo);
      if (!m) return { why: `Hugging Face does not know ${repo} (or could not be reached)` };
      if (hasSafetensors(m) && !/gguf/i.test(m.id)) return done(m, hop ? `base model of ${start}` : 'Hugging Face repo');
      const base = [m.cardData?.base_model].flat().find(Boolean);
      if (!base) return { why: `${repo} has no safetensors and names no base model to take instead` };
      repo = base;
    }
    return { why: `No safetensors model found from ${s}` };
  }

  // An Ollama library model: look in its publisher's repos.
  const name = s.split(':')[0].toLowerCase();
  if (name.includes('/')) return { why: `${s} is from an Ollama user namespace: there is no known Hugging Face repo for it` };
  if (!o.allowUncensored && (name.endsWith(HERETIC_SUFFIX) || (s.split(':')[1] ?? '').endsWith(HERETIC_SUFFIX) || /abliterat|uncensor/.test(name))) return { why: 'Already uncensored' };
  const org = PUBLISHERS.find(([re]) => re.test(name))?.[1];
  if (!org) return { why: `No known Hugging Face publisher for "${name}" (made here, or not from a big publisher)` };
  const sizeTag = /(?:^|[-_])(e?\d+(?:\.\d+)?[mb])(?:$|[-_])/i.exec(s.split(':')[1] ?? '')?.[1];
  const list = (await o.get(`https://huggingface.co/api/models?author=${org}&search=${encodeURIComponent(sizeTag ?? '')}&limit=500&sort=downloads&direction=-1`).catch(() => undefined)) as
    | { id: string }[]
    | undefined;
  if (!list) return { why: 'Hugging Face could not be reached' };
  const repo = matchRepo(s, o.params, list.map((m) => m.id));
  if (!repo) return { why: `No ${org} repo on Hugging Face matches ${s}` };
  const m = await info(repo);
  if (!m || !hasSafetensors(m)) return { why: `${repo} has no safetensors files` };
  return done(m, `${org}'s repo for ${s}`);
}

/** Hugging Face models already downloaded into this HiveMind (the trainer's cache) that hold safetensors. */
export function cachedHfModels(hfHome: string): string[] {
  const hub = join(hfHome, 'hub');
  if (!existsSync(hub)) return [];
  const out: string[] = [];
  for (const d of readdirSync(hub)) {
    const m = /^models--(.+?)--(.+)$/.exec(d);
    if (!m) continue;
    try {
      const snaps = join(hub, d, 'snapshots');
      if (readdirSync(snaps).some((s) => readdirSync(join(snaps, s)).some((f) => f.endsWith('.safetensors')))) out.push(`${m[1]}/${m[2]}`);
    } catch {
      /* not a finished download */
    }
  }
  return out;
}
