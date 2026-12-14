import type { LoadedModel, Machine, MachineServer } from '@hivemind/shared';
import type { FastifyInstance } from 'fastify';
import { describe } from '../errors.js';
import { requireUser } from './auth.js';
import { adapterFor, hostOf, originOf, usableRows, type ProviderRow } from './providers.js';
import { allowedFor } from '../services/access.js';
import { routerStatus } from '../services/routerStatus.js';

/** localhost in its various spellings is "this server"; any other host stands for itself. */
const LOCALHOST = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const machineKey = (host: string) => (LOCALHOST.has(host) ? 'localhost' : host);
const machineLabel = (host: string) => (LOCALHOST.has(host) ? 'This server' : host);

/**
 * GET /api/machines — the Machines overview. Every AI server (Ollama, ComfyUI, Colibri, …) this user may use,
 * grouped by the host it runs on, with a live status per server: reachable? GPU in use? which models are loaded?
 * Local servers are probed (a quick check on the user's own LAN); cloud providers are listed as configured but not
 * called from here. Providers pointing at the same host:port (an Ollama and its CPU/decision twin) are one server.
 */
export function machineRoutes(app: FastifyInstance) {
  app.get('/api/machines', { preHandler: requireUser }, async (req): Promise<Machine[]> => {
    const user = req.user!;
    const access = allowedFor(user);
    const rows = usableRows(user, access).filter((r) => r.enabled);

    // One probe per server: group the providers by the address they point at.
    const byServer = new Map<string, ProviderRow[]>();
    for (const r of rows) {
      const key = originOf(r.base_url);
      byServer.set(key, [...(byServer.get(key) ?? []), r]);
    }

    const probed = await Promise.all(
      [...byServer.values()].map(async (group): Promise<{ host: string; local: boolean; server: MachineServer }> => {
        // The GPU (non-CPU) provider's name and kind stand for the server.
        const r = [...group].sort((a, b) => (a.cpu_only ?? 0) - (b.cpu_only ?? 0))[0];
        const host = hostOf(r.base_url);
        const server: MachineServer = {
          providerId: r.id,
          name: r.name,
          kind: r.kind,
          preset: r.preset,
          baseUrl: r.base_url,
          cpuOnly: !!r.cpu_only,
          ...(group.length > 1 && { alsoUsedBy: group.filter((g) => g.id !== r.id).map((g) => g.name) }),
        };
        // Cloud providers: shown as configured, never called from the overview.
        if (!r.local) return { host, local: false, server };

        const adapter = adapterFor(r);
        try {
          let reachable: boolean | undefined;
          let loaded: LoadedModel[] | undefined;
          // 1. What is loaded (Ollama); this also proves the server is up.
          if (adapter.loaded) {
            const models = await adapter.loaded();
            // Only the models this user may use (Settings → Access).
            loaded = models.filter((m) => group.some((g) => access.model(g.id, m.model)));
            reachable = true;
          }
          // 2. GPU memory and a reachability check for servers that don't list loaded models (ComfyUI).
          if (adapter.health) {
            const h = await adapter.health();
            reachable = h.reachable;
            if (h.gpu) server.gpu = h.gpu;
          } else if (reachable === undefined) {
            // Neither (Colibri, a custom local server): a model list proves it is up.
            await adapter.listModels();
            reachable = true;
          }
          server.reachable = reachable;
          if (loaded) server.loaded = loaded;
          // R93: ollama-gpu-router: which model sits on which GPU route, and its idle moves.
          if (r.kind === 'ollama' && reachable) {
            const rs = await routerStatus(r.base_url);
            if (rs) server.router = { ...rs, routes: rs.routes.map((x) => ({ ...x, models: x.models.filter((m) => group.some((g) => access.model(g.id, m.model))) })) };
          }
        } catch (err) {
          server.reachable = false;
          server.error = describe(err).message;
        }
        return { host, local: true, server };
      }),
    );

    // Group the servers into machines (one per host); the cloud providers share one bucket.
    const machines = new Map<string, Machine>();
    for (const { host, local, server } of probed) {
      const key = local ? `local:${machineKey(host)}` : 'cloud';
      let m = machines.get(key);
      if (!m) {
        m = { host: local ? machineKey(host) : 'cloud', label: local ? machineLabel(host) : 'Cloud providers', local, servers: [] };
        machines.set(key, m);
      }
      m.servers.push(server);
    }

    // Local machines first (by label), cloud last.
    return [...machines.values()].sort((a, b) => Number(b.local) - Number(a.local) || a.label.localeCompare(b.label));
  });
}
