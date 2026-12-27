import type { LoadedModel, ProviderMemory } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useIsPhone } from '../phone';
import { toast } from '../notify';

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;

/** Where a loaded model is: "1.2 GB RAM", "4.6 GB GPU" or "6.9 GB: 0.6 GB GPU + 6.3 GB RAM". */
function where(m: LoadedModel): string {
  // R110: the GPU's name ("RTX 3080", "Tesla T4") when the Ollama router says which one it is on.
  const g = m.gpu && m.gpu !== 'CPU' ? m.gpu : 'GPU';
  if (!m.vramBytes) return `${gb(m.sizeBytes)} RAM`;
  if (m.vramBytes >= m.sizeBytes * 0.98) return `${gb(m.sizeBytes)} on ${g}`;
  return `${gb(m.sizeBytes)}: ${gb(m.vramBytes)} ${g} + ${gb(m.sizeBytes - m.vramBytes)} RAM`;
}

/** "unloads in 3 min", "kept warm" or nothing. */
function until(m: LoadedModel): string {
  if (m.keptWarm) {
    const last = m.keptWarm.lastAt ? `, last ${new Date(m.keptWarm.lastAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
    return m.keptWarm.reloads ? `kept warm (reloaded ${m.keptWarm.reloads}× today${last})` : 'kept warm';
  }
  if (!m.expiresAt) return '';
  const ms = Date.parse(m.expiresAt) - Date.now();
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms > 7 * 86_400_000) return 'stays loaded';
  if (ms > 2 * 3_600_000) return `unloads in ${Math.round(ms / 3_600_000)} h`;
  return `unloads in ${Math.max(1, Math.round(ms / 60_000))} min`;
}

/** "just now", "12 min ago", "3 h ago". */
function ago(at: number): string {
  const min = Math.round((Date.now() - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 120) return `${min} min ago`;
  return `${Math.round(min / 60)} h ago`;
}

/** Header button: what Ollama holds in RAM/VRAM, and a way to clear it. */
export function MemoryButton() {
  const [open, setOpen] = useState(false);
  const phone = useIsPhone();
  const [mem, setMem] = useState<ProviderMemory[]>([]);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const load = async () => setMem(await api<ProviderMemory[]>('/api/memory', { quiet: true }).catch(() => []));

  useEffect(() => {
    load();
    const t = setInterval(load, open ? 3000 : 15000);
    return () => clearInterval(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const total = mem.reduce((s, p) => s + p.models.reduce((a, m) => a + m.sizeBytes, 0), 0);
  const count = mem.reduce((s, p) => s + p.models.length, 0);
  const onGpu = mem.reduce((s, p) => s + p.models.reduce((a, m) => a + m.vramBytes, 0), 0);

  const inUse = mem.some((p) => p.models.some((m) => m.runs?.length));

  const unload = async (providerId?: string, model?: string) => {
    setBusy(true);
    try {
      const r = await api<{ unloaded: string[]; failed: { model: string; error: string }[]; stoppedRuns?: number }>('/api/memory/unload', { body: { providerId, model } });
      const stopped = r.stoppedRuns ?? 0;
      const runs = `${stopped} run${stopped === 1 ? '' : 's'}`;
      const models = `${r.unloaded.length} model${r.unloaded.length === 1 ? '' : 's'}`;
      if (stopped && r.unloaded.length) toast(`Stopped ${runs} and unloaded ${models}`, 'ok');
      else if (r.unloaded.length) toast(`Unloaded ${models} from memory`, 'ok');
      else if (stopped) toast(`Stopped ${runs}`, 'ok');
      else if (!r.failed.length) toast('Nothing was loaded', 'info');
      for (const f of r.failed) toast(`Could not unload ${f.model}: ${f.error}`);
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative" ref={box}>
      <button className="btn-ghost hm-tap flex items-center gap-2" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={`h-2 w-2 rounded-full ${count ? 'bg-amber-400' : 'bg-slate-600'}`} />
        {/* P2: on a phone a small chip in the header row ("2 · 9.3 GB"), never a row of its own. */}
        {phone ? (count ? `${count} · ${gb(total)}` : 'Free') : count ? `${count} loaded · ${gb(total)}${onGpu ? ` · GPU ${gb(onGpu)}` : ''}` : 'Memory free'}
      </button>
      {open && (
        // P1: on a phone the popover opens inside the screen (right-aligned, at most the screen width).
        <div className={`${phone ? 'fixed inset-x-2 top-14 max-h-[70vh] overflow-y-auto' : 'absolute right-0 mt-2 w-96'} z-40 space-y-3 rounded-lg border border-[#30363d] bg-[#161b22] p-3 shadow-xl`}>
          <div className="flex items-center">
            <h3 className="font-semibold">Loaded models</h3>
            <button className="btn ml-auto bg-red-600 hover:bg-red-500" disabled={busy || count === 0} onClick={() => unload()}>
              {busy ? 'Unloading…' : inUse ? 'Stop & unload all' : 'Unload all'}
            </button>
          </div>
          {mem.length === 0 && <p className="text-sm text-slate-400">No local providers.</p>}
          {mem.map((p) => (
            <div key={p.providerId} className="space-y-1 border-t border-[#30363d] pt-2 text-sm">
              <div className="text-xs text-slate-400" title={p.usedBy?.join(', ')}>
                {p.name}
                {p.usedBy && <span className="text-slate-500"> — used by: {p.usedBy.join(', ')}</span>}
              </div>
              {p.gpus && (
                <div className="flex flex-wrap gap-x-3 text-[11px] text-slate-500" title="Free memory per GPU right now (other apps such as ComfyUI count too)">
                  {p.gpus.map((g) => (
                    <span key={g.name}>
                      {g.name}: {g.freeBytes !== undefined ? `${gb(g.freeBytes)} free` : '?'}
                      {g.busy ? ' · busy' : ''}
                    </span>
                  ))}
                </div>
              )}
              {p.error && <p className="text-xs text-red-400">{p.error}</p>}
              {!p.error && p.models.length === 0 && <p className="text-xs text-slate-500">Nothing loaded — RAM and VRAM are free.</p>}
              {p.models.map((m, i) => (
                <div key={`${m.model} ${i}`}>
                  <div className="flex items-center gap-2">
                    <span className="line-clamp-2 min-w-0 flex-1 break-all" title={m.model}>
                      {m.model}
                    </span>
                    {m.vramBytes > 0 && m.vramBytes < m.sizeBytes * 0.98 && (
                      <span className="text-amber-400" title="Partly on the processor: slow. It loaded while something else held the card, and goes fully onto the card by itself once there is room">
                        ⚠
                      </span>
                    )}
                    {p.canUnload && (
                      <button className="btn-ghost px-2 py-0.5 text-xs" disabled={busy} onClick={() => unload(p.providerId, m.model)}>
                        {m.runs?.length ? 'Stop & unload' : 'Unload'}
                      </button>
                    )}
                  </div>
                  <div className={`ml-3 text-xs ${m.keptWarm?.error ? 'text-red-400' : 'text-slate-400'}`} title={m.keptWarm?.error}>
                    {where(m)}
                    {until(m) && <span className="text-slate-500"> · {until(m)}</span>}
                  </div>
                  {/* R104: what loaded it, and what used it last. */}
                  <div className="ml-3 text-xs text-sky-300/90">
                    {m.loadedBy
                      ? `Loaded by ${m.loadedBy.by} · ${ago(m.loadedBy.at)}`
                      : m.desk
                        ? 'HiveMind desk model: stays loaded on the CPU on purpose (it plans every chat turn, no GPU)'
                        : m.lastUsedBy
                          ? 'Already loaded when HiveMind last restarted (HiveMind uses it, see below)'
                          : 'Not loaded by HiveMind since its last restart (another app on this Ollama, or before the restart)'}
                  </div>
                  {m.lastUsedBy && (
                    <div className="ml-3 text-xs text-slate-400">
                      Last used by {m.lastUsedBy.by} · {ago(m.lastUsedBy.at)}
                    </div>
                  )}
                  {m.runs?.map((r) => (
                    <div key={r.runId} className="ml-3 truncate text-xs text-slate-400" title={r.runId}>
                      {r.state === 'running' ? '▶ in use by' : '… waiting:'} {r.canvasName ?? 'a run'}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
