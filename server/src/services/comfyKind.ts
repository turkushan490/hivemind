// R356: one finished entry of ComfyUI's history: what was made, how long it took. Never the text of a prompt.
export type ComfyKind = 'picture' | 'cutout' | 'model3d' | 'video' | 'music' | 'other';
export interface ComfyFile { filename: string; subfolder: string; type: string }
export interface ComfyDone { at: number; ms: number; ok: boolean; kind: ComfyKind; model: string; made: number; client: string; files: ComfyFile[] }

const MODEL = /\.(safetensors|gguf|ckpt|pth)$/i;
const MAIN = ['unet_name', 'ckpt_name', 'model_name', 'model', 'bg_removal_name'];
const END = ['execution_success', 'execution_error', 'execution_interrupted'];
const list = (v: unknown): any[] => (v && typeof v === 'object' ? Object.values(v) : []);

export function comfyDone(entry: unknown): ComfyDone | undefined {
  const e = (entry ?? {}) as { prompt?: any[]; outputs?: unknown; status?: { status_str?: string; messages?: unknown } };
  const time = (names: string[]) => list(e.status?.messages).find((m) => Array.isArray(m) && names.includes(m[0]) && typeof m[1]?.timestamp === 'number')?.[1].timestamp as number | undefined;
  const start = time(['execution_start']);
  const end = time(END);
  if (start === undefined || end === undefined) return undefined;

  const files = new Map<string, ComfyFile>();
  for (const f of list(e.outputs).flatMap(list).flatMap(list)) {
    if (typeof f?.filename !== 'string') continue;
    const file = { filename: f.filename, subfolder: String(f.subfolder ?? ''), type: String(f.type ?? '') };
    files.set(Object.values(file).join('/'), file);
  }
  const nodes = list(e.prompt?.[2]);
  const inputs = nodes.flatMap((n) => Object.entries(n?.inputs ?? {})).filter((i): i is [string, string] => typeof i[1] === 'string' && MODEL.test(i[1]));
  const model = (MAIN.map((k) => inputs.find(([name]) => name === k)).find(Boolean) ?? inputs[0])?.[1] ?? '';

  const made = (ext: RegExp) => [...files.values()].some((f) => ext.test(f.filename));
  const has = (type: RegExp) => nodes.some((n) => type.test(String(n?.class_type ?? '')));
  const kind: ComfyKind =
    made(/\.(glb|gltf|obj|stl|ply|fbx|usdz)$/i) || has(/trellis|pixal3d|hunyuan3d|SaveGLB|triposr/i) ? 'model3d'
    : made(/\.(mp4|webm|mov|mkv|gif)$/i) ? 'video'
    : made(/\.(mp3|ogg|wav|flac|opus|m4a)$/i) ? 'music'
    : has(/RemoveBackground|BackgroundRemoval/i) && !has(/KSampler|SamplerCustom/i) ? 'cutout'
    : made(/\.(png|jpe?g|webp)$/i) || has(/KSampler|SamplerCustom/i) ? 'picture'
    : 'other';
  const ok = e.status?.status_str === 'success';
  return {
    at: end, ms: Math.max(0, end - start), ok, kind,
    model: model.split(/[\\/]/).pop()!.replace(MODEL, ''),
    made: !ok ? 0 : kind === 'model3d' ? 1 : Math.max(1, files.size),
    client: String(e.prompt?.[3]?.client_id ?? ''),
    files: [...files.values()],
  };
}
