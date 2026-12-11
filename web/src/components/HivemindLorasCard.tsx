import { useEffect, useState } from 'react';
import { api } from '../api';

interface Lora {
  name: string;
  file: string;
  baseModel?: string;
  triggers: string[];
  sizeBytes?: number;
  modified?: string;
}

const mb = (b?: number) => (b ? `${Math.round(b / 1024 ** 2)} MB` : '');

/** The LoRAs the chat agent downloaded: ComfyUI's loras/HiveMind/ (listed through LoRA Manager in ComfyUI). */
export function HivemindLorasCard({ active }: { active: boolean }) {
  const [list, setList] = useState<Lora[] | undefined>();
  const [error, setError] = useState('');
  const load = () =>
    api<{ folder: string; loras: Lora[] }>('/api/chat/hivemind-loras')
      .then((r) => {
        setList(r.loras);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    if (active) void load();
  }, [active]);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <h2 className="font-semibold">LoRAs downloaded by HiveMind</h2>
        <span className="text-xs text-slate-400">ComfyUI · loras/HiveMind/</span>
        <button type="button" className="btn-ghost ml-auto text-xs" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {error && <p className="text-sm text-amber-400">Could not list them: {error}</p>}
      {list && !list.length && !error && <p className="text-sm text-slate-400">None yet. When the chat needs a character or style LoRA it does not have, it downloads one here (through LoRA Manager in ComfyUI).</p>}
      {!!list?.length && (
        <ul className="divide-y divide-slate-800 text-sm">
          {list.map((l) => (
            <li key={l.file} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
              <span className="font-medium">{l.name}</span>
              <span className="text-xs text-slate-400">{l.file}</span>
              {l.baseModel && <span className="text-xs text-slate-400">{l.baseModel}</span>}
              {l.sizeBytes ? <span className="text-xs text-slate-400">{mb(l.sizeBytes)}</span> : null}
              {!!l.triggers.length && <span className="text-xs text-slate-300">trigger: {l.triggers.join(', ')}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
