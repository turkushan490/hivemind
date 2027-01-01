import { useEffect, useState } from 'react';
import { api } from '../api';
import { copyText } from '../copyText';
import { toast } from '../notify';
import { Dialog } from './Dialog';
import { Select } from './Select';

/** R330: the settings of a program that uses HiveMind, filled in completely: address, key and model. */

interface Key { id: string; name: string; prefix: string }
export interface ApiModel { id: string; name?: string; hivemind?: { kind?: string; tools?: boolean | string; contextLength?: number } }
export type ConfigFor = 'any' | 'opencode';

export function configText(kind: ConfigFor, o: { base: string; key: string; model: string; models: ApiModel[] }): string {
  if (kind === 'any') return `OPENAI_BASE_URL=${o.base}\nOPENAI_API_KEY=${o.key}\nOPENAI_MODEL=${o.model}\n`;
  return JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      model: `hivemind/${o.model}`,
      provider: {
        hivemind: {
          npm: '@ai-sdk/openai-compatible',
          name: 'HiveMind',
          options: { baseURL: o.base, apiKey: o.key },
          models: Object.fromEntries(
            [...(o.models.some((m) => m.id === o.model) ? [] : [{ id: o.model } as ApiModel]), ...o.models]
              .filter((m) => m.hivemind?.tools || m.id === o.model)
              .map((m) => [m.id, { name: m.name ?? m.id, tool_call: true, ...(m.hivemind?.contextLength && { limit: { context: m.hivemind.contextLength, output: 8192 } }) }]),
          ),
        },
      },
    },
    null,
    2,
  );
}

export function ApiConfig({ keyId, onClose }: { keyId?: string; onClose: () => void }) {
  const [keys, setKeys] = useState<Key[]>();
  const [id, setId] = useState(keyId ?? '');
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState('');
  const [models, setModels] = useState<ApiModel[]>([]);
  const [model, setModel] = useState('auto');
  const [kind, setKind] = useState<ConfigFor>('any');

  useEffect(() => {
    void api<Key[]>('/api/tokens', { quiet: true }).then((k) => (setKeys(k), setId((now) => now || (k.at(-1)?.id ?? ''))), () => setKeys([]));
    void api<{ data: ApiModel[] }>('/v1/models', { quiet: true }).then((m) => setModels(m.data.filter((x) => x.id === 'auto' || x.hivemind?.kind === 'model')), () => {});
  }, []);
  useEffect(() => {
    if (!id) return;
    let gone = false;
    setKey('');
    setProblem('');
    void api<{ token: string }>(`/api/tokens/${id}/key`, { quiet: true }).then(
      (r) => !gone && setKey(r.token),
      (e: Error) => !gone && setProblem(e.message),
    );
    return () => {
      gone = true;
    };
  }, [id]);

  const make = async () => {
    const t = await api<{ id: string }>('/api/tokens', { body: { name: 'My program' } }).catch(() => undefined);
    if (!t) return;
    setKeys(await api<Key[]>('/api/tokens'));
    setId(t.id);
  };
  const text = (k: string) => configText(kind, { base: `${location.origin}/v1`, key: k, model, models });
  const prefix = keys?.find((k) => k.id === id)?.prefix ?? 'hm_';

  return (
    <Dialog title="Connect a program" onClose={onClose} wide>
      {keys?.length === 0 ? (
        <button type="button" className="btn min-h-10" onClick={() => void make()}>
          Make an API key
        </button>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="space-y-1 text-xs text-slate-400">
              <span>API key</span>
              <Select className="input w-full text-sm" value={id} onChange={(e) => setId(e.target.value)} aria-label="API key">
                {keys?.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="space-y-1 text-xs text-slate-400">
              <span>Model</span>
              <Select className="input w-full text-sm" value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
                {!models.some((m) => m.id === 'auto') && <option value="auto">auto</option>}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id === 'auto' ? 'Auto: HiveMind picks' : m.name ?? m.id}
                  </option>
                ))}
              </Select>
            </label>
            <label className="space-y-1 text-xs text-slate-400">
              <span>Program</span>
              <Select className="input w-full text-sm" value={kind} onChange={(e) => setKind(e.target.value as ConfigFor)} aria-label="Program">
                <option value="any">Any program</option>
                <option value="opencode">OpenCode</option>
              </Select>
            </label>
          </div>
          {problem && <p className="text-sm text-amber-300">{problem}</p>}
          <div className="relative">
            <button
              type="button"
              className="btn absolute right-2 top-2 min-h-9 px-3 text-xs"
              disabled={!key}
              onClick={() => void copyText(text(key)).then((ok) => toast(ok ? 'Copied, with the key and the model filled in' : 'Could not copy: the browser did not allow it', ok ? 'ok' : 'info'))}
            >
              Copy
            </button>
            <pre className="max-h-72 overflow-auto rounded-md border border-[#30363d] bg-[#161b22] p-3 pt-14 text-xs text-slate-300">{text(`${prefix}…`)}</pre>
          </div>
        </>
      )}
    </Dialog>
  );
}
