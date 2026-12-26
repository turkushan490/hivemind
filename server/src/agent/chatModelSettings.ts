// Settings → Chat: which model the chat agent picks per difficulty level, for locked and unlocked chats, the desk
// model that plans each turn, and how pictures are made. Stored one JSON row per owner (chat_model_settings),
// merged over the defaults on read so a new field never breaks an old row.
import type { ChatLevel, ChatModelSettings } from '@hivemind/shared';
import { db } from '../db/index.js';
import { DEFAULT_SUPERVISOR, normalizeSupervisor } from './supervisor.js';
import { DEFAULT_GPU_PRIORITY, normalizeGpuPriority, type GpuPrioritySettings } from '../services/gpuPriority.js';

const LEVELS: ChatLevel[] = ['easy', 'normal', 'hard'];

/** The house picture model: WAI Illustrious (SDXL checkpoint) — the user's LoRAs are made for it. */
export const DEFAULT_PICTURE_MODEL = 'waiIllustriousSDXL_v170';

/** The easy level ANSWERS on the GPU fast model: the CPU desk model plans only (2026-12-11: an easy answer on the desk
 *  ran at 9.7 tok/s, 1 min 24 s, and re-read the conversation 25–30 s per step). */
export const FAST_ANSWER_MODEL = 'ollama/huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M';
/** R193: writes the Blender scripts in Auto; not installed = the chat's own model does it. */
export const MODEL_3D = 'ollama/qwen3.6:35b-a3b-coding';
/** R125: a model without content limits, by its name (the makers say so there): the only kind Auto may take in an unlocked chat. */
export const isOpenModel = (id: string) => /uncensored|abliterat|heretic|unrestricted|unfiltered|decensored|desk-unlocked/i.test(id);
/** A CPU desk / planner model: never the model that answers at a level. */
export const isDeskAnswerModel = (id: string) => /^ollama-cpu\/|(^|\/)(hivemind-desk-|hivebot-desk)/i.test(id);

/**
 * The owner's choices (2026-12): easy = the GPU fast model (it was the CPU desk model), normal = OmniCoder, hard = Colibri's
 * qwen36-35b-opus-abliterated. Locked chats use the same models with a strict "stay safe" instruction (the owner
 * accepted one uncensored model with a locked instruction); the easy/planner model is the plain desk model there.
 * A model that isn't installed is skipped at run time (the agent falls back to the planner model and says so).
 */
export const DEFAULT_CHAT_MODEL_SETTINGS: ChatModelSettings = {
  locked: {
    easy: FAST_ANSWER_MODEL,
    normal: 'ollama/zfujicute/OmniCoder-Qwen3.5-9B-Claude-4.6-Opus-Uncensored-v2-GGUF:latest',
    hard: 'colibri/qwen36-35b-opus-abliterated',
  },
  unlocked: {
    easy: FAST_ANSWER_MODEL,
    normal: 'ollama/zfujicute/OmniCoder-Qwen3.5-9B-Claude-4.6-Opus-Uncensored-v2-GGUF:latest',
    hard: 'colibri/qwen36-35b-opus-abliterated',
  },
  // On the GPU Ollama, not the CPU one: the CPU desk model is far too slow to read a picture. The ~4.4GB desk model
  // fits beside an SDXL checkpoint on the 16GB T4 (or Ollama offloads gracefully), so it runs on the GPU when it can.
  pictureReader: { locked: 'ollama/hivemind-desk-cpu:latest', unlocked: 'ollama/hivemind-desk-unlocked:latest' },
  // An uncensored, local vision model that RELIABLY fits the GPU. The 30b-a3b (19.6GB) does not fit the 16GB T4 — it
  // spills to CPU and hangs ("stuck"), so the check never finishes and pictures pass unchecked. At ~6.1GB the 8b loads
  // in seconds after ComfyUI unloads, judges the picture, and unloads again. Abliterated so it can also see and judge
  // wrongly-made NSFW pictures. Swap flow: ComfyUI unloads → checker loads → check → checker unloads → GPU back.
  pictureChecker: { locked: 'ollama/huihui_ai/qwen3-vl-abliterated:8b', unlocked: 'ollama/huihui_ai/qwen3-vl-abliterated:8b' },
  // The planner decides the whole plan and which tools to run every message, so it must be fast: GPU Ollama, not CPU.
  planner: { locked: 'ollama/hivemind-desk-cpu:latest', unlocked: 'ollama/hivemind-desk-unlocked:latest' },
  // Uncensored, non-thinking, native tool calls, fast — a good fast-step for the agent's small steps (the base qwen3.5:4b
  // was a thinking model: slow to first token and it refused NSFW in unlocked chats). Abliterated, so unlocked work is
  // never blocked; it only runs mechanical steps (look, copy, test), not the final content.
  fastStep: { locked: 'ollama/huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M', unlocked: 'ollama/huihui_ai/qwen3-abliterated:4b-instruct-2507-q4_K_M' },
  // R193: the owner's choice (2026-12-26) for 3D models only: nicer shapes than the unrestricted models that fit here.
  model3d: { locked: MODEL_3D, unlocked: MODEL_3D },
  images: {
    providerId: 'comfyui',
    preferred: DEFAULT_PICTURE_MODEL,
    agentChooses: true,
    unet: 'flux-2-klein-9b-fp8.safetensors',
    clip: 'qwen_3_8b_fp8mixed.safetensors',
    vae: 'flux2-vae.safetensors',
    steps: 4,
    width: 832,
    height: 1216,
  },
  pictureCheck: { enabled: true, pass: 80, doubt: 60 },
  supervisor: DEFAULT_SUPERVISOR,
  gpuMove: true,
  liveToolCalls: true,
  gpuPriority: { ...DEFAULT_GPU_PRIORITY },
};

const str = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 300) : '');
const int = (v: unknown, min: number, max: number, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : d);

/** Any partial shape merged over the defaults into a complete, valid ChatModelSettings. */
export function normalizeChatModelSettings(raw: unknown, base: ChatModelSettings = DEFAULT_CHAT_MODEL_SETTINGS): ChatModelSettings {
  const o = (raw ?? {}) as Partial<ChatModelSettings>;
  const set = (from: Record<ChatLevel, string> | undefined, fallback: Record<ChatLevel, string>): Record<ChatLevel, string> =>
    Object.fromEntries(
      LEVELS.map((l) => {
        const id = str(from?.[l]) || fallback[l];
        return [l, isDeskAnswerModel(id) ? (isDeskAnswerModel(fallback[l]) ? FAST_ANSWER_MODEL : fallback[l]) : id];
      }),
    ) as Record<ChatLevel, string>;
  const pair = (from: { locked?: string; unlocked?: string } | undefined, fallback: { locked: string; unlocked: string }) => ({
    locked: str(from?.locked) || fallback.locked,
    unlocked: str(from?.unlocked) || fallback.unlocked,
  });
  const im = (o.images ?? {}) as Partial<ChatModelSettings['images']>;
  const bi = base.images ?? DEFAULT_CHAT_MODEL_SETTINGS.images;
  return {
    locked: set(o.locked, base.locked),
    unlocked: set(o.unlocked, base.unlocked),
    pictureReader: pair(o.pictureReader, base.pictureReader),
    pictureChecker: pair(o.pictureChecker, base.pictureChecker ?? DEFAULT_CHAT_MODEL_SETTINGS.pictureChecker),
    planner: pair(o.planner, base.planner ?? DEFAULT_CHAT_MODEL_SETTINGS.planner),
    fastStep: { locked: typeof o.fastStep?.locked === 'string' ? o.fastStep.locked.trim() : (base.fastStep ?? DEFAULT_CHAT_MODEL_SETTINGS.fastStep!).locked, unlocked: typeof o.fastStep?.unlocked === 'string' ? o.fastStep.unlocked.trim() : (base.fastStep ?? DEFAULT_CHAT_MODEL_SETTINGS.fastStep!).unlocked },
    model3d: {
      locked: typeof o.model3d?.locked === 'string' ? str(o.model3d.locked) : (base.model3d ?? DEFAULT_CHAT_MODEL_SETTINGS.model3d!).locked,
      unlocked: typeof o.model3d?.unlocked === 'string' ? str(o.model3d.unlocked) : (base.model3d ?? DEFAULT_CHAT_MODEL_SETTINGS.model3d!).unlocked,
    },
    images: {
      providerId: str(im.providerId) || bi.providerId,
      // An old row (fixed FLUX.2 Klein setup, no `preferred`) migrates to WAI Illustrious + the agent choosing.
      preferred: str(im.preferred) || bi.preferred || DEFAULT_PICTURE_MODEL,
      agentChooses: typeof im.agentChooses === 'boolean' ? im.agentChooses : (bi.agentChooses ?? true),
      unet: str(im.unet) || bi.unet,
      clip: str(im.clip) || bi.clip,
      vae: str(im.vae) || bi.vae,
      steps: int(im.steps, 1, 50, bi.steps),
      width: int(im.width, 256, 2048, bi.width),
      height: int(im.height, 256, 2048, bi.height),
    },
    pictureCheck: (() => {
      const pc = (o.pictureCheck ?? {}) as Partial<NonNullable<ChatModelSettings['pictureCheck']>>;
      const bp = base.pictureCheck ?? DEFAULT_CHAT_MODEL_SETTINGS.pictureCheck!;
      const pass = int(pc.pass, 1, 100, bp.pass);
      return { enabled: typeof pc.enabled === 'boolean' ? pc.enabled : bp.enabled, pass, doubt: Math.min(int(pc.doubt, 0, 99, bp.doubt), pass - 1) };
    })(),
    supervisor: normalizeSupervisor(o.supervisor, base.supervisor ?? DEFAULT_SUPERVISOR),
    gpuMove: typeof o.gpuMove === 'boolean' ? o.gpuMove : (base.gpuMove ?? true),
    liveToolCalls: typeof o.liveToolCalls === 'boolean' ? o.liveToolCalls : (base.liveToolCalls ?? true),
    gpuPriority: normalizeGpuPriority(o.gpuPriority, base.gpuPriority ?? DEFAULT_GPU_PRIORITY),
  };
}

export function getChatModelSettings(ownerId: string): ChatModelSettings {
  const row = db.prepare('SELECT settings FROM chat_model_settings WHERE owner_id = ?').get(ownerId) as { settings: string } | undefined;
  if (!row) return structuredClone(DEFAULT_CHAT_MODEL_SETTINGS);
  try {
    return normalizeChatModelSettings(JSON.parse(row.settings));
  } catch {
    return structuredClone(DEFAULT_CHAT_MODEL_SETTINGS);
  }
}

/** Merges the given partial over the owner's current settings, stores it, and returns the stored result. */
export function setChatModelSettings(ownerId: string, partial: unknown): ChatModelSettings {
  const merged = normalizeChatModelSettings(partial, getChatModelSettings(ownerId));
  db.prepare(
    `INSERT INTO chat_model_settings (owner_id, settings, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(owner_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at`,
  ).run(ownerId, JSON.stringify(merged));
  return merged;
}

/** The model id this chat should use at a level: the per-lock set from the owner's settings. */
export function modelForLevel(settings: ChatModelSettings, lock: 'locked' | 'unlocked', level: ChatLevel): string {
  return settings[lock][level];
}

/** R92: the GPU watcher is one per server: it runs unless an owner turned "Move models to the GPU when it frees up" off. */
export function gpuMoveEnabled(): boolean {
  try {
    const rows = db.prepare('SELECT settings FROM chat_model_settings').all() as { settings: string }[];
    return !rows.some((r) => {
      try {
        return (JSON.parse(r.settings) as { gpuMove?: unknown }).gpuMove === false;
      } catch {
        return false;
      }
    });
  } catch {
    return true;
  }
}

/** R188: the GPU priority settings are one per server: an admin's, the one saved last (else the defaults). */
export function gpuPriorityFromSettings(): GpuPrioritySettings {
  try {
    const rows = db
      .prepare("SELECT s.settings FROM chat_model_settings s JOIN users u ON u.id = s.owner_id WHERE u.role = 'admin' ORDER BY s.updated_at DESC")
      .all() as { settings: string }[];
    for (const r of rows) {
      try {
        const g = (JSON.parse(r.settings) as { gpuPriority?: unknown }).gpuPriority;
        if (g && typeof g === 'object') return normalizeGpuPriority(g);
      } catch {}
    }
  } catch {}
  return DEFAULT_GPU_PRIORITY;
}
