// R93: ollama-gpu-router (the user's own Ollama image) runs one Ollama per GPU route (T4, 1650, CPU) and itself moves
// idle models up to a higher GPU once it is free. GET /router/status says which model is on which route and the last
// moves. HiveMind shows it on the Machines page, and the R92 GPU watcher steps back for servers that have the router
// (two movers would fight). A plain Ollama answers 404: null, and everything works as before.
import type { RouterStatus } from '@hivemind/shared';

const cache = new Map<string, { at: number; v: RouterStatus | null }>();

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
