// R93: ollama-gpu-router (the user's own Ollama image) runs one Ollama per GPU route (T4, 1650, CPU) and itself moves
// idle models up to a higher GPU once it is free. GET /router/status says which model is on which route and the last
// moves. HiveMind shows it on the Machines page, and the R92 GPU watcher steps back for servers that have the router
// (two movers would fight). A plain Ollama answers 404: null, and everything works as before.
import type { RouterStatus } from '@hivemind/shared';

const cache = new Map<string, { at: number; v: RouterStatus | null }>();

/** R110: "GPU 0 (NVIDIA GeForce RTX 3080)" → "RTX 3080", "GPU 1 (Tesla T4)" → "Tesla T4". */
export const gpuLabel = (name: string, cpu = false): string =>
  cpu ? 'CPU' : name.includes(') + GPU ') ? name.split(' + ').map((n) => gpuLabel(n)).join(' + ') : name.replace(/^GPU \d+ \((.+)\)$/, '$1').replace(/^NVIDIA\s+/i, '').replace(/^GeForce\s+/i, '').trim() || name;
const bareModel = (m: string) => m.trim().toLowerCase().replace(/:latest$/, '');
/** R110: the GPU each model runs on, by model name (no :latest). */
export const gpuOfModels = (st: RouterStatus | null): Map<string, string> =>
  new Map((st?.routes ?? []).flatMap((r) => r.models.map((m) => [bareModel(m.model), gpuLabel(r.name, r.cpu)] as [string, string])));
export const modelKey = bareModel;

/**
 * R220: what is really empty on a card. The router's free memory counts the models it can unload there as free ("9.2 GB
 * free" with 5.6 GB of a model on it): right for choosing a card, wrong for a person who looks if the card is used.
 */
export const reallyFree = (r: { freeBytes?: number; models: { vramBytes: number }[] }): number | undefined =>
  r.freeBytes === undefined ? undefined : Math.max(0, r.freeBytes - r.models.reduce((a, m) => a + m.vramBytes, 0));
/** R220: the GPU of one loaded copy: the same model can be on two cards at once, told apart by what it holds there. */
export const gpuOfCopy = (st: RouterStatus | null, m: { model: string; sizeBytes: number; vramBytes: number }): string | undefined => {
  const on = (st?.routes ?? []).filter((r) => r.models.some((x) => bareModel(x.model) === bareModel(m.model)));
  const r = on.find((r) => r.models.some((x) => bareModel(x.model) === bareModel(m.model) && x.vramBytes === m.vramBytes && x.sizeBytes === m.sizeBytes)) ?? on[0];
  return r && gpuLabel(r.name, r.cpu);
};

export async function routerStatus(base: string, maxAgeMs = 5000): Promise<RouterStatus | null> {
  const b = base.replace(/\/+$/, '');
  const c = cache.get(b);
  if (c && Date.now() - c.at < maxAgeMs) return c.v;
  let v: RouterStatus | null = null;
  try {
    const res = await fetch(`${b}/router/status`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const d = (await res.json()) as {
        routes?: { option: number; name: string; cpu: boolean; uuid?: string; free_mb: number; inflight: number; models?: { name: string; size: number; size_vram: number }[] }[];
        moves?: { at: string; model: string; from: string; to: string; ok: boolean; why?: string }[];
        idle_move?: boolean;
      };
      if (Array.isArray(d.routes))
        v = {
          idleMove: d.idle_move !== false,
          routes: d.routes.map((r) => ({
            option: r.option,
            name: r.name,
            cpu: !!r.cpu,
            ...(r.uuid && { uuid: r.uuid }),
            ...(r.free_mb >= 0 && { freeBytes: r.free_mb * 1024 * 1024 }),
            busy: r.inflight > 0,
            calls: r.inflight,
            models: (r.models ?? []).map((m) => ({ model: m.name, sizeBytes: m.size, vramBytes: m.size_vram })),
          })),
          moves: (d.moves ?? []).slice(-8).reverse().map((m) => ({ at: m.at, model: m.model, from: m.from, to: m.to, ok: m.ok, ...(m.why && { why: m.why }) })),
        };
    }
  } catch {
    /* not reachable: treat as a plain Ollama */
  }
  cache.set(b, { at: Date.now(), v });
  return v;
}
