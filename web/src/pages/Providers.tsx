import type { ModelInfo, ProviderInfo, ProviderPreset } from '@hivemind/shared';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Dialog } from '../components/Dialog';
import { toast } from '../notify';
import { DecisionDialog, EngineDialog, EnginePanel, loadEngine, type EngineStatus } from './LocalEngine';
import { DecisionBars } from '../canvas/DecisionBars';
import type { DecisionEvent } from '@hivemind/shared';

type Status = { state: 'checking' } | { state: 'ok'; total: number; free: number } | { state: 'error'; error: string };

const GROUPS: { title: string; hint: string; ids: string[] }[] = [
  { title: 'Free', hint: 'Local models and cloud providers with a free key — no credit card.', ids: ['ollama', 'openrouter', 'groq', 'gemini'] },
  { title: 'Paid', hint: 'Pay per use or a subscription, with your own key.', ids: ['anthropic', 'openai', 'opencode-go', 'opencode-zen'] },
  { title: 'Other', hint: 'Any OpenAI-compatible server (LM Studio, vLLM, LiteLLM, Azure, ...).', ids: ['custom'] },
  {
    title: 'Decisions',
    hint: 'Decision models answer yes/no, choice and score questions with probabilities in ~0.1 s — for Decide blocks, the Auto model and the Jev router.',
    ids: ['typesafe', 'ollama-decisions', 'openai-decisions', 'clef-cloud'],
  },
];

export function Providers({ isAdmin }: { isAdmin: boolean }) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [status, setStatus] = useState<Record<string, Status>>({});

  const check = async (p: ProviderInfo, fresh = false) => {
    setStatus((s) => ({ ...s, [p.id]: { state: 'checking' } }));
    try {
      const models = await api<ModelInfo[]>(`/api/providers/${p.id}/models${fresh ? '?fresh=1' : ''}`, { quiet: true });
      setStatus((s) => ({ ...s, [p.id]: { state: 'ok', total: models.length, free: models.filter((m) => m.free).length } }));
      return true;
    } catch (err) {
      setStatus((s) => ({ ...s, [p.id]: { state: 'error', error: (err as Error).message } }));
      return false;
    }
  };

  const load = async () => {
    const [list, pre] = await Promise.all([api<ProviderInfo[]>('/api/providers'), api<ProviderPreset[]>('/api/providers/presets')]);
    setProviders(list);
    setPresets(pre);
    list.filter((p) => p.enabled).forEach((p) => check(p));
  };
  useEffect(() => {
    load();
  }, []);

  // The Ollama inside HiveMind: shown on the Ollama card, and used by the decision models too.
  const [engine, setEngine] = useState<EngineStatus | null>(null);
  useEffect(() => {
    if (isAdmin) loadEngine().then(setEngine).catch(() => {});
  }, [isAdmin]);
  // While it installs or starts, the status comes in until it is done.
  const working = engine?.job?.state === 'running' || engine?.state === 'starting';
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => {
      loadEngine()
        .then((n) => {
          setEngine(n);
          if (n.job?.state === 'running' || n.state === 'starting') return;
          if (n.job?.state === 'done' && n.state === 'running') toast('Ollama runs in HiveMind now', 'ok');
          load();
        })
        .catch(() => {});
    }, 1000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [working]);
  const changed = () => {
    load();
    if (isAdmin) loadEngine().then(setEngine).catch(() => {});
  };

  return (
    <div className="space-y-6">
      {GROUPS.map((g) => (
        <section key={g.title} className="space-y-2">
          <div className="flex items-baseline gap-3">
            <h2 className="text-lg font-semibold">{g.title}</h2>
            <span className="text-sm text-slate-400">{g.hint}</span>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            {g.ids
              .map((id) => presets.find((p) => p.id === id))
              .filter((p): p is ProviderPreset => !!p)
              // Local and custom AI servers are added by an admin (the server calls their address); users still see the ones that exist.
              .filter((p) => isAdmin || (!p.local && !!p.baseUrl) || providers.some((x) => x.preset === p.id))
              .map((preset) => (
                <ProviderCard
                  key={preset.id}
                  preset={preset}
                  // The CPU side of the Ollama in HiveMind is not a card of its own: its models are ticked in the engine panel.
                  rows={providers.filter((p) => p.preset === preset.id && !(engine?.cpuSide && p.id === engine.cpuSide.id))}
                  status={status}
                  isAdmin={isAdmin}
                  onCheck={check}
                  onChanged={changed}
                  engine={engine}
                  onEngine={setEngine}
                />
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ProviderCard(props: {
  preset: ProviderPreset;
  rows: ProviderInfo[];
  status: Record<string, Status>;
  isAdmin: boolean;
  onCheck: (p: ProviderInfo, fresh?: boolean) => Promise<boolean>;
  onChanged: () => void;
  engine: EngineStatus | null;
  onEngine: (s: EngineStatus) => void;
}) {
  const { preset, rows, status, isAdmin, engine, onEngine: setEngine } = props;
  const [adding, setAdding] = useState(false);
  const [engineOpen, setEngineOpen] = useState(false);
  const [decisionsOpen, setDecisionsOpen] = useState(false);
  const [editKey, setEditKey] = useState<Record<string, string>>({});
  // The install in this card's pop-up is done: close it; the decision card goes on with its own questions.
  const installing = engine?.job?.state === 'running' || engine?.state === 'starting';
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !installing && engineOpen && engine?.job?.state === 'done' && engine.state === 'running') {
      setEngineOpen(false);
      if (preset.id === 'ollama-decisions') setDecisionsOpen(true);
    }
    was.current = installing;
  }, [installing, engineOpen, engine, preset.id]);
  const closeEngine = useCallback(() => setEngineOpen(false), []);
  const [tested, setTested] = useState<Record<string, DecisionEvent>>({});

  return (
    <div className="card space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{preset.name}</h3>
        {preset.local && <span className="rounded bg-emerald-900/50 px-1.5 text-xs text-emerald-300">local</span>}
        {preset.free && !preset.local && <span className="rounded bg-emerald-900/50 px-1.5 text-xs text-emerald-300">free key</span>}
        {!preset.free && preset.id !== 'custom' && <span className="rounded bg-slate-700 px-1.5 text-xs">paid</span>}
        <button className={`${rows.length ? 'btn-ghost' : 'btn'} ml-auto px-2 py-0.5 text-xs`} onClick={() => setAdding(true)}>
          {rows.length ? '+ Add another' : '+ Add'}
        </button>
      </div>
      {preset.note && <p className="text-sm text-slate-400">{preset.note}</p>}

      {preset.id === 'ollama' && engine && (engine.installed || engine.job?.state === 'running') && (
        <EnginePanel status={engine} onStatus={setEngine} onChanged={props.onChanged} onSettings={() => setEngineOpen(true)} />
      )}
      {engine && engineOpen && <EngineDialog status={engine} onStatus={setEngine} onChanged={props.onChanged} onClose={closeEngine} />}
      {engine && decisionsOpen && <DecisionDialog status={engine} onChanged={props.onChanged} onClose={() => setDecisionsOpen(false)} />}
      {adding && (
        <AddProvider
          preset={preset}
          isAdmin={isAdmin}
          engine={engine}
          onEngine={() => {
            setAdding(false);
            if (preset.id === 'ollama-decisions' && engine?.installed) setDecisionsOpen(true);
            else if (engine?.installed && !rows.some((r) => r.baseUrl === engine.url))
              void api<EngineStatus>('/api/engines/ollama/use', { body: {} }).then((s) => {
                setEngine(s);
                props.onChanged();
                toast('Ollama in HiveMind added', 'ok');
              }, () => {});
            else setEngineOpen(true);
          }}
          onClose={() => setAdding(false)}
          onAdded={async (p) => {
            setAdding(false);
            props.onChanged();
            if (await props.onCheck(p, true)) toast(`${preset.name} connected`, 'ok');
            else toast(`${preset.name} was saved, but the test failed — check the key or URL`);
          }}
        />
      )}

      {rows.map((p) => {
        const st = status[p.id];
        return (
          <div key={p.id} className="space-y-2 rounded-md border border-[#30363d] bg-[#0d1117] p-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className={`h-2 w-2 rounded-full ${!p.enabled ? 'bg-slate-600' : st?.state === 'ok' ? 'bg-emerald-400' : st?.state === 'error' ? 'bg-red-500' : 'bg-amber-400'}`} />
              <span className="font-medium">{p.name}</span>
              {!p.shared && <span className="rounded bg-slate-700 px-1.5 text-xs">only you</span>}
              <span className="truncate text-xs text-slate-500">{p.baseUrl}</span>
            </div>
            <p className={`text-xs ${st?.state === 'error' ? 'text-red-400' : 'text-slate-400'}`}>
              {!p.enabled
                ? 'Disabled'
                : st?.state === 'ok'
                  ? `Connected · ${st.total} models${st.free && st.free !== st.total ? ` · ${st.free} free` : ''}`
                  : st?.state === 'error'
                    ? st.error
                    : 'Checking…'}
            </p>
            {preset.needsKey && (
              <div className="flex gap-2">
                <input
                  className="input py-1"
                  type="password"
                  placeholder={p.hasKey ? 'Key saved — type a new one to replace it' : 'API key'}
                  value={editKey[p.id] ?? ''}
                  onChange={(e) => setEditKey((k) => ({ ...k, [p.id]: e.target.value }))}
                />
                <button
                  className="btn-ghost"
                  disabled={!editKey[p.id]}
                  onClick={async () => {
                    await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { apiKey: editKey[p.id] } });
                    setEditKey((k) => ({ ...k, [p.id]: '' }));
                    if (await props.onCheck(p, true)) toast('Key updated and working', 'ok');
                  }}
                >
                  Save key
                </button>
              </div>
            )}
            {p.local && (
              <label className="flex items-start gap-2 rounded-md border border-[#30363d] px-2 py-1.5 text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={p.parallel}
                  onChange={async (e) => {
                    await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { parallel: e.target.checked } });
                    toast(e.target.checked ? 'Local models now run at the same time' : 'Local models now run one at a time', 'ok');
                    props.onChanged();
                  }}
                />
                <span>
                  <span className="font-medium text-slate-200">Run models at the same time</span>
                  <span className="block text-slate-500">
                    Off: one model at a time, safest for the GPU. On: blocks on this server run together — only when the models fit in GPU memory
                    together, otherwise Ollama swaps them and it gets slower. Cloud AIs always run at the same time.
                  </span>
                </span>
              </label>
            )}
            {p.local && (p.kind === 'ollama' || (p.kind === 'decision' && p.preset.startsWith('ollama'))) && (
              <label className="flex items-start gap-2 rounded-md border border-[#30363d] px-2 py-1.5 text-xs">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={!!p.cpuOnly}
                  onChange={async (e) => {
                    await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { cpuOnly: e.target.checked } });
                    toast(e.target.checked ? 'This server now runs its models on the CPU' : 'This server uses the GPU again', 'ok');
                    props.onChanged();
                  }}
                />
                <span>
                  <span className="font-medium text-slate-200">CPU only</span>
                  <span className="block text-slate-500">
                    Its models run on the processor and never wait for the GPU, so they can answer while the GPU is busy (for example Jev deciding while colibri or
                    ComfyUI holds the GPU). Slower per word than the GPU for big models.
                  </span>
                </span>
              </label>
            )}
            {!p.local && (p.kind === 'openai' || p.kind === 'anthropic') && <ModelSizes providerId={p.id} />}
            {tested[p.id] && (
              <div className="hm-pop space-y-1 rounded-md border border-indigo-900/60 bg-indigo-950/20 p-2">
                <p className="text-[11px] text-slate-400">Spam example from the Jev guide (a scam comment):</p>
                <DecisionBars d={tested[p.id]} />
              </div>
            )}
            <div className="flex gap-1">
              <button
                className="btn-ghost"
                onClick={async () => {
                  if (!(await props.onCheck(p, true)) || preset.kind !== 'decision') return;
                  // Decision providers also answer the spam example, so the key and model are proven to work.
                  try {
                    const r = await api<{ model: string; ms: number; answers: Record<string, any> }>(`/api/providers/${p.id}/test-decision`, { method: 'POST', quiet: true });
                    setTested((t) => ({ ...t, [p.id]: toDecisionEvent(r) }));
                    toast(`${p.name} decided in ${r.ms} ms`, 'ok');
                  } catch (err) {
                    toast((err as Error).message);
                  }
                }}
              >
                Test
              </button>
              <button
                className="btn-ghost"
                onClick={async () => {
                  await api(`/api/providers/${p.id}`, { method: 'PATCH', body: { enabled: !p.enabled } });
                  props.onChanged();
                }}
              >
                {p.enabled ? 'Disable' : 'Enable'}
              </button>
              <button
                className="btn-ghost ml-auto text-red-400"
                onClick={async () => {
                  if (!confirm(`Remove ${p.name}? Workflows using it will stop working.`)) return;
                  await api(`/api/providers/${p.id}`, { method: 'DELETE' });
                  props.onChanged();
                }}
              >
                Remove
              </button>
            </div>
          </div>
        );
      })}

      {preset.id === 'openrouter' && <OpenRouterFree />}
    </div>
  );
}

/** The pop-up to add a provider. Ollama first asks: do you have one running, or should HiveMind install it? */
function AddProvider(props: {
  preset: ProviderPreset;
  isAdmin: boolean;
  engine: EngineStatus | null;
  onEngine: () => void;
  onClose: () => void;
  onAdded: (p: ProviderInfo) => void;
}) {
  const { preset, engine, onClose } = props;
  const [ask, setAsk] = useState((preset.id === 'ollama' || preset.id === 'ollama-decisions') && !!engine);
  const [name, setName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [shared, setShared] = useState(true);
  const [busy, setBusy] = useState(false);
  const askUrl = preset.id === 'ollama' || preset.id === 'custom' || preset.id === 'ollama-decisions';

  const connect = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      props.onAdded(await api<ProviderInfo>('/api/providers', { body: { preset: preset.id, name: name || undefined, apiKey: apiKey || undefined, baseUrl: baseUrl || undefined, shared } }));
    } catch {
      // api() already showed the reason
      setBusy(false);
    }
  };

  if (ask)
    return (
      <Dialog title={`Add ${preset.name}`} onClose={onClose}>
        <p className="text-sm text-slate-300">{engine?.installed ? 'Where does it run?' : 'Do you already have an Ollama running?'}</p>
        <button
          className="block w-full rounded-md border border-indigo-600 bg-indigo-950/30 p-3 text-left hover:bg-indigo-950/60 disabled:opacity-50"
          disabled={!engine?.available}
          onClick={props.onEngine}
        >
          <span className="font-medium">{engine?.installed ? 'In HiveMind' : 'No, install it in HiveMind'}</span>
          <span className="block text-xs text-slate-400">
            {engine?.installed
              ? `Ollama with GPU routing is installed here already${preset.id === 'ollama-decisions' ? ': pick the decision model and where it runs' : ': see or change its cards and limits'}.`
              : engine?.available
                ? 'Ollama with GPU routing, no extra Docker. You pick the cards, their order and the limits.'
                : 'Not possible here: this needs the HiveMind Docker image.'}
          </span>
        </button>
        <button className="block w-full rounded-md border border-[#30363d] p-3 text-left hover:bg-slate-800/60" onClick={() => setAsk(false)}>
          <span className="font-medium">{engine?.installed ? 'On another server' : 'Yes, connect to it'}</span>
          <span className="block text-xs text-slate-400">In its own Docker, or on another computer in your network.</span>
        </button>
      </Dialog>
    );

  return (
    <Dialog title={`Add ${preset.name}`} onClose={onClose}>
      <form className="space-y-3" onSubmit={connect}>
        {preset.steps && preset.steps.length > 0 && (
          <ol className="list-decimal space-y-0.5 pl-5 text-xs text-slate-400">
            {preset.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        )}
        {askUrl && (
          <label className="block text-sm">
            Address
            <input className="input mt-1 w-full" autoFocus placeholder={preset.baseUrl || 'http://server:port/v1'} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </label>
        )}
        {(preset.needsKey || preset.id === 'custom') && (
          <label className="block text-sm">
            {preset.needsKey ? 'API key' : 'API key (optional)'}
            <input className="input mt-1 w-full" type="password" autoComplete="off" autoFocus={!askUrl} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
        )}
        {preset.keyUrl && (
          <a className="block text-sm text-indigo-400 hover:underline" href={preset.keyUrl} target="_blank" rel="noreferrer">
            {preset.free ? 'Get a free key →' : 'Get a key →'}
          </a>
        )}
        <label className="block text-sm">
          Name (optional)
          <input className="input mt-1 w-full" placeholder={preset.name} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {props.isAdmin && (
          <label className="flex items-center gap-2 text-sm text-slate-300">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Share with all users
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn" disabled={busy || (preset.needsKey && !apiKey) || (preset.id === 'custom' && !baseUrl)}>
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const SPAM_LEVELS = ['Negative', 'Neutral', 'Positive'];

/** The test answer as the canvas shows decisions. */
function toDecisionEvent(r: { model: string; ms: number; answers: Record<string, any> }): DecisionEvent {
  return {
    model: r.model,
    ms: r.ms,
    answers: Object.entries(r.answers).map(([name, a]) =>
      a.type === 'noul'
        ? { name, type: 'noul', p: a.p }
        : a.type === 'choice'
          ? { name, type: 'choice', pick: a.choice, probabilities: a.probabilities }
          : a.type === 'score'
            ? { name, type: 'score', score: a.score, levels: SPAM_LEVELS, probabilities: a.probabilities }
            : { name, type: a.type },
    ),
  };
}

/** OpenRouter's free models, shown before a key exists so you know what you get. */
function OpenRouterFree() {
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  useEffect(() => {
    api<ModelInfo[]>('/api/catalog/openrouter-free', { quiet: true })
      .then(setModels)
      .catch(() => setModels([]));
  }, []);
  if (!models?.length) return null;
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-slate-400">{models.length} free models on OpenRouter right now</summary>
      <ul className="mt-2 max-h-48 space-y-0.5 overflow-y-auto text-xs text-slate-300">
        {models.map((m) => (
          <li key={m.model} className="flex gap-2">
            <span className="truncate">{m.name}</span>
            {m.contextLength && <span className="ml-auto text-slate-500">{Math.round(m.contextLength / 1000)}k ctx</span>}
          </li>
        ))}
      </ul>
    </details>
  );
}

/**
 * Model sizes for a remote AI server: it doesn't say how big its models are, but apps do need it (HiveBot puts
 * Ultron's deep questions on "the big model", the largest one in /api/models). Written down per model here.
 */
function ModelSizes({ providerId }: { providerId: string }) {
  const [open, setOpen] = useState(false);
  const [sizes, setSizes] = useState<Record<string, { sizeBytes?: number; params?: string }>>({});
  const [names, setNames] = useState<string[]>([]);
  const [form, setForm] = useState({ model: '', sizeGb: '', params: '' });
  useEffect(() => {
    if (!open) return;
    void api<Record<string, { sizeBytes?: number; params?: string }>>(`/api/providers/${providerId}/sizes`, { quiet: true }).then(setSizes).catch(() => {});
    void api<ModelInfo[]>(`/api/providers/${providerId}/models`, { quiet: true })
      .then((ms) => setNames(ms.map((m) => m.model)))
      .catch(() => {});
  }, [open, providerId]);
  const save = async (model: string, sizeGb: string, params: string) => {
    try {
      setSizes(await api(`/api/providers/${providerId}/sizes`, { method: 'PUT', body: { model, sizeGb: Number(sizeGb) || 0, params } }));
      setForm({ model: '', sizeGb: '', params: '' });
    } catch {}
  };
  const listId = `sizes-${providerId}`;
  return (
    <details className="rounded-md border border-[#30363d] px-2 py-1.5 text-xs" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-slate-300">Model sizes{Object.keys(sizes).length ? ` (${Object.keys(sizes).length})` : ''}</summary>
      <p className="mt-1 text-slate-500">This server doesn&apos;t say how big its models are. Apps such as HiveBot pick &quot;the big model&quot; by size, so write it down here.</p>
      <div className="mt-2 space-y-1">
        {Object.entries(sizes).map(([model, s]) => (
          <div key={model} className="flex flex-wrap items-center gap-2">
            <span className="break-all text-slate-200">{model}</span>
            <span className="text-slate-500">
              {s.sizeBytes ? `${Math.round(s.sizeBytes / 1e9)} GB` : ''} {s.params ?? ''}
            </span>
            <button className="btn-ghost ml-auto px-2 py-0.5" onClick={() => save(model, '0', '')}>
              Remove
            </button>
          </div>
        ))}
      </div>
      <div className="mt-2 grid gap-1 sm:grid-cols-[1fr_6rem_7rem_auto]">
        <input className="input py-1" list={listId} placeholder="model" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} />
        <datalist id={listId}>
          {names.map((n) => (
            <option key={n} value={n} />
          ))}
        </datalist>
        <input className="input py-1" type="number" min={0} placeholder="GB" value={form.sizeGb} onChange={(e) => setForm({ ...form, sizeGb: e.target.value })} />
        <input className="input py-1" placeholder="e.g. 400B" value={form.params} onChange={(e) => setForm({ ...form, params: e.target.value })} />
        <button className="btn-ghost" disabled={!form.model.trim() || (!Number(form.sizeGb) && !form.params.trim())} onClick={() => save(form.model.trim(), form.sizeGb, form.params)}>
          Save
        </button>
      </div>
    </details>
  );
}
