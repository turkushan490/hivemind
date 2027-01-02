// R294: two small picture jobs on the owner's ComfyUI, when it has the model for them: the mask of what stands in front
// (background remover) and a real enlargement (upscale model). Undefined = this ComfyUI cannot do it: the caller uses Pillow.
// Under the same GPU lock and room rules as every other picture job; only our own job is ever taken out of its queue.
import { randomUUID } from 'node:crypto';
import type { User } from '../api/auth.js';
import { gpuFreerFor, resolverFor } from '../api/providers.js';
import { baseUrlOf, comfyError } from '../agent/chatImages.js';
import { withHostLock } from '../engine/run.js';
import { makeRoomForComfy, withComfyRoom } from './comfyRoom.js';
import { talkActive } from './gpuPriority.js';
import { comfyClient } from './usageLog.js';

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
const ROOM = 3 * 1024 ** 3;

/** The names a loader node offers on this ComfyUI; [] when the node is not there. */
async function offers(base: string, node: string, input: string, f: typeof fetch): Promise<string[]> {
  const r = await f(`${base}/object_info/${node}`, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
  if (!r?.ok) return [];
  const j = (await r.json().catch(() => ({}))) as Record<string, { input?: { required?: Record<string, unknown[]> } }>;
  const v = j[node]?.input?.required?.[input]?.[0];
  return Array.isArray(v) ? v.map(String) : [];
}

export async function editGraph(base: string, want: 'mask' | 'bigger', image: string, f: typeof fetch = fetch): Promise<Graph | undefined> {
  const load = { class_type: 'LoadImage', inputs: { image } };
  if (want === 'mask') {
    const info = await f(`${base}/object_info/LoadBackgroundRemovalModel`, { signal: AbortSignal.timeout(15_000) }).then((r) => (r.ok ? r.json() : {})).catch(() => ({})) as Record<string, { input?: { required?: Record<string, unknown[]> } }>;
    const [input, spec] = Object.entries(info.LoadBackgroundRemovalModel?.input?.required ?? {})[0] ?? [];
    const names = Array.isArray(spec?.[0]) ? (spec[0] as string[]) : [];
    const model = names.find((n) => /birefnet/i.test(n)) ?? names[0];
    if (!input || !model) return undefined;
    return { load, model: { class_type: 'LoadBackgroundRemovalModel', inputs: { [input]: model } }, mask: { class_type: 'RemoveBackground', inputs: { bg_removal_model: ['model', 0], image: ['load', 0], resolution: 1024 } }, pic: { class_type: 'MaskToImage', inputs: { mask: ['mask', 0] } }, out: { class_type: 'PreviewImage', inputs: { images: ['pic', 0] } } };
  }
  const names = await offers(base, 'UpscaleModelLoader', 'model_name', f);
  // A general photo model first; one for drawings also does photos, only softer.
  const model = names.find((n) => /ultrasharp|real.?esrgan.*x4(?!.*anime)|nomos|remacri/i.test(n)) ?? names.find((n) => /4x|x4/i.test(n)) ?? names[0];
  if (!model) return undefined;
  return { load, model: { class_type: 'UpscaleModelLoader', inputs: { model_name: model } }, big: { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['model', 0], image: ['load', 0] } }, out: { class_type: 'PreviewImage', inputs: { images: ['big', 0] } } };
}

/** Sends the picture, runs the job, gives the picture that came out. */
export async function runEdit(o: { base: string; want: 'mask' | 'bigger'; png: Buffer; signal: AbortSignal; fetchImpl?: typeof fetch; pollMs?: number }): Promise<Buffer | undefined> {
  const f = o.fetchImpl ?? fetch;
  const name = `hivemind-edit-${randomUUID()}.png`;
  const graph = await editGraph(o.base, o.want, name, f);
  if (!graph) return undefined;
  const ok = async (r: Response, what: string) => {
    if (!r.ok) throw new Error(`ComfyUI ${what}: HTTP ${r.status}`);
    return r;
  };
  const fd = new FormData();
  fd.append('image', new Blob([new Uint8Array(o.png)], { type: 'image/png' }), name);
  const up = (await (await ok(await f(`${o.base}/upload/image`, { method: 'POST', body: fd, signal: o.signal }), 'upload')).json()) as { name: string };
  graph.load.inputs.image = up.name;
  const post = (path: string, body: unknown, signal?: AbortSignal) => f(`${o.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...(signal && { signal }) });
  const { prompt_id: id } = (await (await ok(await post('/prompt', { prompt: graph, client_id: comfyClient('hivemind-chat') }, o.signal), 'prompt')).json()) as { prompt_id?: string };
  if (!id) throw new Error('ComfyUI refused the picture job');
  try {
    for (const until = Date.now() + 5 * 60_000; ; ) {
      if (Date.now() > until) throw new Error('ComfyUI took longer than 5 minutes for this picture');
      await new Promise((r) => setTimeout(r, o.pollMs ?? 1000));
      if (o.signal.aborted) throw new Error('Stopped');
      const h = ((await (await ok(await f(`${o.base}/history/${id}`, { signal: o.signal }), 'history')).json()) as Record<string, { status?: { status_str?: string; messages?: unknown }; outputs?: Record<string, { images?: { filename: string; subfolder: string; type: string }[] }> }>)[id];
      if (h?.status?.status_str === 'error') throw new Error(`ComfyUI failed: ${comfyError(h.status.messages)}`);
      const img = h?.outputs?.out?.images?.[0];
      if (img) return Buffer.from(await (await ok(await f(`${o.base}/view?${new URLSearchParams({ filename: img.filename, subfolder: img.subfolder, type: img.type })}`, { signal: o.signal }), 'view')).arrayBuffer());
    }
  } catch (e) {
    const q = (await f(`${o.base}/queue`, { signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => ({}))) as { queue_running?: unknown[][] };
    if ((q.queue_running ?? []).some((x) => Array.isArray(x) && x[1] === id)) await post('/interrupt', { prompt_id: id }).catch(() => {});
    await post('/queue', { delete: [id] }).catch(() => {});
    throw e;
  }
}

/** The same with the GPU rules of the chat's pictures. */
export async function comfyEdit(user: User, providerId: string | undefined, want: 'mask' | 'bigger', png: Buffer, signal: AbortSignal): Promise<Buffer | undefined> {
  if (!providerId) return undefined;
  const base = baseUrlOf(providerId);
  if (!(await editGraph(base, want, 'x.png'))) return undefined;
  const provider = await resolverFor(user)(providerId);
  return withHostLock(
    provider.hostKey,
    async () => {
      const room = () => makeRoomForComfy(user.id, ROOM, 'background', { comfyProviderId: providerId, job: 'a picture edit', signal });
      await room().catch(() => []);
      if (!talkActive()) await gpuFreerFor(user)(provider.hostKey, providerId).catch(() => {});
      return withComfyRoom(() => runEdit({ base, want, png, signal }), room, { signal });
    },
    { signal, label: 'Chat picture edit', model: 'comfyui' },
  );
}
