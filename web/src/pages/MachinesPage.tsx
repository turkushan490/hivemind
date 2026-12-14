import type { LoadedModel, Machine, MachineServer } from '@hivemind/shared';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;

/** Where a loaded model sits: "1.2 GB RAM", "4.6 GB GPU" or a split. */
function where(m: LoadedModel): string {
  if (!m.vramBytes) return `${gb(m.sizeBytes)} RAM`;
  if (m.vramBytes >= m.sizeBytes * 0.98) return `${gb(m.sizeBytes)} GPU`;
  return `${gb(m.sizeBytes)}: ${gb(m.vramBytes)} GPU + ${gb(m.sizeBytes - m.vramBytes)} RAM`;
}

const KINDS: Record<string, string> = { ollama: 'Ollama', comfyui: 'ComfyUI', openai: 'OpenAI-compatible', anthropic: 'Anthropic', decision: 'Decisions' };

/** A small coloured dot + label for a server's reachability. */
function Status({ s }: { s: MachineServer }) {
  if (s.reachable === undefined)
    return (
      <span className="flex items-center gap-1.5 text-xs text-slate-400" title="Cloud provider — configured, not checked from here">
        <span className="h-2 w-2 rounded-full bg-slate-500" /> configured
      </span>
    );
  if (s.reachable)
    return (
      <span className="flex items-center gap-1.5 text-xs text-emerald-300">
        <span className="h-2 w-2 rounded-full bg-emerald-400" /> reachable
      </span>
    );
  return (
    <span className="flex items-center gap-1.5 text-xs text-red-400" title={s.error}>
      <span className="h-2 w-2 rounded-full bg-red-500" /> unreachable
    </span>
  );
}

/** A GPU memory bar (used / total) for servers that report it (ComfyUI). */
function GpuBar({ gpu }: { gpu: NonNullable<MachineServer['gpu']> }) {
  const { freeBytes, totalBytes } = gpu;
  if (freeBytes === undefined || !totalBytes) return null;
  const used = Math.max(0, totalBytes - freeBytes);
  const pct = Math.min(100, Math.round((used / totalBytes) * 100));
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-xs text-slate-400">
        <span>GPU memory</span>
        <span>
          {gb(used)} / {gb(totalBytes)} used
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-[#30363d]">
        <div className={`h-full ${pct > 85 ? 'bg-red-500' : pct > 60 ? 'bg-amber-400' : 'bg-emerald-500'}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const ago = (iso: string) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

/** R93: ollama-gpu-router — every route (T4, 1650, CPU) with the models on it, and the last idle moves. */
function RouterRoutes({ r }: { r: NonNullable<MachineServer['router']> }) {
  return (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-slate-400">
        GPU router · {r.routes.length} options, tried in this order
        <span className="ml-1 text-slate-500">{r.idleMove ? '· 🚀 idle models move up to a faster GPU once it is free' : '· idle move off'}</span>
      </div>
      {r.routes.map((x) => (
        <div key={x.option} className="rounded border border-[#30363d] px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded bg-[#21262d] px-1.5 text-xs text-slate-400">{x.option}</span>
            <span className="font-medium">{x.name}</span>
            {x.busy && <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-xs text-sky-300">answering</span>}
            {x.freeBytes !== undefined && <span className="ml-auto text-xs text-slate-500">{gb(x.freeBytes)} free for models</span>}
          </div>
          {x.models.length ? (
            x.models.map((m) => (
              <div key={m.model} className="mt-0.5 flex items-center gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate" title={m.model}>
                  {m.model}
                </span>
                <span className={`shrink-0 text-xs ${!x.cpu && m.vramBytes < m.sizeBytes * 0.98 ? 'text-amber-300' : 'text-slate-400'}`}>
                  {x.cpu ? `${gb(m.sizeBytes)} CPU` : where(m)}
                </span>
              </div>
            ))
          ) : (
            <div className="mt-0.5 text-xs text-slate-500">nothing loaded</div>
          )}
        </div>
      ))}
      {r.moves.length > 0 && (
        <div className="text-xs text-slate-500">
          {r.moves.map((m) => (
            <div key={`${m.at}${m.model}`} title={m.why}>
              {m.ok ? '🚀' : '⚠'} {ago(m.at)}: {m.model.split('/').pop()} {m.from} → {m.to}
              {m.why ? ` (${m.why})` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ServerCard({ s }: { s: MachineServer }) {
  const onGpu = (s.loaded ?? []).some((m) => m.vramBytes > 0);
  return (
    <div className="space-y-2 rounded-md border border-[#30363d] bg-[#0d1117] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{s.name}</span>
        <span className="rounded bg-[#21262d] px-1.5 py-0.5 text-xs text-slate-400">{KINDS[s.kind] ?? s.kind}</span>
        {s.cpuOnly && (
          <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-xs text-sky-300" title="Runs on the CPU only (num_gpu 0) — never waits for the GPU">
            CPU only
          </span>
        )}
        {onGpu && !s.cpuOnly && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-300" title="A model is loaded in GPU memory">
            GPU in use
          </span>
        )}
        <span className="ml-auto">
          <Status s={s} />
        </span>
      </div>
      <div className="font-mono text-xs text-slate-500">{s.baseUrl}</div>
      {s.alsoUsedBy && <div className="text-xs text-slate-500">Also: {s.alsoUsedBy.join(', ')}</div>}
      {s.error && <p className="text-xs text-red-400">{s.error}</p>}
      {s.gpu && <GpuBar gpu={s.gpu} />}
      {s.router && <RouterRoutes r={s.router} />}
      {!s.router && s.reachable && s.loaded !== undefined && (
        <div className="space-y-1">
          <div className="text-xs font-medium text-slate-400">{s.loaded.length ? `Loaded models (${s.loaded.length})` : 'No models loaded — RAM and VRAM are free.'}</div>
          {s.loaded.map((m) => (
            <div key={m.model} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate" title={m.model}>
                {m.model}
              </span>
              <span className="shrink-0 text-xs text-slate-400">{where(m)}</span>
              {m.runs?.length ? <span className="shrink-0 text-xs text-sky-300" title="In use by a run">▶ {m.runs.length}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MachineCard({ m }: { m: Machine }) {
  const reachable = m.servers.filter((s) => s.reachable === true).length;
  const probed = m.servers.filter((s) => s.reachable !== undefined).length;
  const loaded = m.servers.reduce((n, s) => n + (s.loaded?.length ?? 0), 0);
  return (
    <section className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">{m.label}</h2>
        {m.local ? (
          <span className="rounded bg-[#21262d] px-1.5 py-0.5 text-xs text-slate-400">{m.host}</span>
        ) : (
          <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-xs text-violet-300">cloud</span>
        )}
        <span className="ml-auto text-xs text-slate-400">
          {m.servers.length} server{m.servers.length === 1 ? '' : 's'}
          {probed > 0 && ` · ${reachable}/${probed} up`}
          {loaded > 0 && ` · ${loaded} model${loaded === 1 ? '' : 's'} loaded`}
        </span>
      </div>
      <div className="grid gap-2 lg:grid-cols-2">
        {m.servers.map((s) => (
          <ServerCard key={s.providerId} s={s} />
        ))}
      </div>
    </section>
  );
}

/**
 * Machines overview: every AI server (Ollama, ComfyUI, Colibri, …) grouped by the host it runs on, with its live
 * status — reachable? GPU in use? which models are loaded? Local servers are probed; cloud providers are listed.
 */
export function MachinesPage({ active }: { active: boolean }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    const r = await api<Machine[]>('/api/machines', { quiet: true }).catch(() => null);
    if (r) setMachines(r);
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!active) return;
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [active, load]);

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-lg font-semibold">Machines</h1>
        <span className="text-sm text-slate-400">Your AI servers, grouped by the machine they run on, with live status.</span>
        <button className="btn-ghost ml-auto text-sm" onClick={load}>
          Refresh
        </button>
      </div>
      {loaded && machines.length === 0 && <p className="card text-sm text-slate-400">No AI servers yet. Add one in Settings → AI providers.</p>}
      {machines.map((m) => (
        <MachineCard key={`${m.local ? m.host : 'cloud'}`} m={m} />
      ))}
    </div>
  );
}
