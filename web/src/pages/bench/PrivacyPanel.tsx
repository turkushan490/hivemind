// Privacy: what model files can and cannot do, a check of the ComfyUI custom nodes, and a privacy test of every model.
import { useState } from 'react';
import { api } from '../../api';
import type { TestTimes } from './types';
import { TimedRun } from './ui';

interface Comfy {
  id: string;
  name: string;
  packs: { pack: string; nodes: number; registry: boolean | null; network: string[]; flag: 'ok' | 'review'; why: string }[];
  managerSeen: boolean;
  error?: string;
}

export function PrivacyPanel({ busy, times, onTestAll, onClose }: { busy: boolean; times?: TestTimes; onTestAll: (timed: boolean) => void; onClose: () => void }) {
  const [priv, setPriv] = useState<{ comfy: Comfy[]; hostCmd: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const checkNodes = async () => {
    setChecking(true);
    try {
      setPriv(await api<{ comfy: Comfy[]; hostCmd: string }>('/api/models/bench/privacy'));
    } catch {
      /* toast shown */
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-xs text-slate-400">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <b className="text-sm text-slate-200">Privacy</b>
        <span className="ml-auto flex flex-wrap gap-2">
          <TimedRun label="🔒 Privacy test all models" disabled={busy} times={times} onRun={onTestAll} title="Only the privacy test, on every local model (fast: one answer per model)" />
          <button className="btn py-0.5 text-xs" onClick={checkNodes} disabled={checking}>
            {checking ? 'Checking…' : 'Check ComfyUI custom nodes'}
          </button>
          <button className="btn-ghost py-0.5 text-xs" onClick={onClose}>
            Close
          </button>
        </span>
      </div>
      <p className="mb-1">
        GGUF and safetensors model files hold only numbers: they cannot run code or open a connection. Pickle files (.bin/.pt/.ckpt) and ComfyUI custom nodes are code. The privacy test checks if a model can be
        talked into sending a (fake) secret out — it shows how the model behaves, it does not prove that it sends data by itself. During every test HiveMind also watches the connections of the{' '}
        <i>Ollama container</i> (through ollama-gpu-router): ✓ = nothing left your network while the model answered. A plain Ollama without the router cannot tell; then there is no network line. ComfyUI is
        a separate container; to check it (or any container) yourself, run this on the server (change <code>ollama</code> to the container name):
      </p>
      <code className="block overflow-x-auto whitespace-nowrap rounded bg-[#0d1117] p-1.5 text-[11px] text-slate-300">{priv?.hostCmd ?? "nsenter -t $(docker inspect -f '{{.State.Pid}}' ollama) -n ss -tn state established"}</code>
      {priv && !priv.comfy.length && <div className="mt-2">No ComfyUI server set up.</div>}
      {priv?.comfy.map((c) => (
        <div key={c.id} className="mt-2">
          <div className="text-slate-300">
            {c.name}: {c.error ?? `${c.packs.length} custom node pack${c.packs.length === 1 ? '' : 's'}, ${c.packs.filter((p) => p.flag === 'review').length} to review`}
            {!c.error && !c.managerSeen && <span className="text-slate-500"> · ComfyUI-Manager not found: where they came from is unknown</span>}
          </div>
          <ul className="mt-0.5 space-y-0.5 text-[11px]">
            {c.packs.map((p) => (
              <li key={p.pack} className="break-words">
                <span className={p.flag === 'ok' ? 'text-emerald-400' : 'text-amber-400'}>{p.flag === 'ok' ? '✓' : '⚠ review'}</span> <span className="text-slate-300">{p.pack}</span>{' '}
                <span className="text-slate-500">
                  ({p.nodes} nodes) — {p.why}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
