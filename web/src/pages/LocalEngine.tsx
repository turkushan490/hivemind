import { useEffect, useState } from 'react';
import { api } from '../api';
import { Dialog } from '../components/Dialog';
import { toast } from '../notify';
import { moveItem, routeItems, type Gpu, type RouteItem } from './engineRoutes';

type Motor = 'standard' | 'moe' | 'chonk';
interface Settings {
  on: boolean;
  motor: Motor;
  routes: string[];
  modelsDir: string;
  cpuCores: number;
  ramGb: number;
  keepFreeGb: number;
  keepAliveMin: number;
  kvCache: 'f16' | 'q8_0' | 'q4_0';
  openToOthers: boolean;
  port: number;
  moeCards?: string[];
  cpuModels?: string[];
}
export interface EngineStatus {
  available: boolean;
  installed?: string;
  latest?: string;
  chonk?: string;
  state: 'stopped' | 'starting' | 'running' | 'failed';
  why?: string;
  job?: { what: 'ollama' | 'chonk'; state: 'running' | 'done' | 'error'; step: string; doneBytes: number; totalBytes: number; error?: string };
  settings: Settings;
  url: string;
  gpus: Gpu[];
  cacheCards: string[];
  cpus: number;
  models: number;
  mapped: boolean;
  replaced: Record<string, string>;
  others: { id: string; name: string; baseUrl: string; cpuOnly: boolean }[];
  log: string;
  /** Decision models in its folder, and the decision provider that uses it. */
  decisionModels: string[];
  decisions?: { id: string; cpuOnly: boolean };
  /** Every chat model in its folder, and the CPU side of this one Ollama. */
  chatModels?: string[];
  cpuSide?: { id: string; name: string };
}

const PATH = '/api/engines/ollama';
export const loadEngine = () => api<EngineStatus>(PATH, { quiet: true });

const MOTORS: { id: Motor; name: string; text: string }[] = [
  { id: 'moe', name: 'llama.cpp with MoE cache', text: 'Mixture-of-experts models that are too big for your card run much faster: the parts they use most stay on the card. Other models run as usual.' },
  { id: 'chonk', name: 'chonk.cpp', text: 'llama.cpp with a tuned MoE cache, by another maker and still very new. Models it cannot open run on Ollama’s own llama.cpp. An extra download.' },
  { id: 'standard', name: 'Standard Ollama', text: 'Exactly as Ollama ships it.' },
];

function Progress({ job }: { job: NonNullable<EngineStatus['job']> }) {
  const loading = job.step.startsWith('Downloading');
  const pct = job.totalBytes ? Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100)) : 0;
  return (
    <div className="space-y-1 text-sm" role="status">
      <div className="flex justify-between text-slate-300">
        <span>{job.step}…</span>
        {loading && job.totalBytes > 0 && (
          <span>
            {(job.doneBytes / 1e9).toFixed(2)} of {(job.totalBytes / 1e9).toFixed(2)} GB · {pct}%
          </span>
        )}
      </div>
      <div className="h-2 overflow-hidden rounded bg-slate-800">
        <div className={`h-full bg-indigo-500 transition-all ${loading ? '' : 'w-full animate-pulse'}`} style={loading ? { width: `${pct}%` } : undefined} />
      </div>
    </div>
  );
}

function Num({ label, hint, value, max, onChange }: { label: string; hint: string; value: number; max: number; onChange: (n: number) => void }) {
  return (
    <label className="block text-sm">
      <span className="text-slate-200">{label}</span>
      <input className="input mt-1 w-full py-1" type="number" min={0} max={max} value={value} onChange={(e) => onChange(Math.max(0, Math.min(max, Number(e.target.value) || 0)))} />
      <span className="mt-0.5 block text-xs text-slate-500">{hint}</span>
    </label>
  );
}

/** Set up (install) or change the Ollama inside HiveMind. */
function EngineForm({ status, onDone, onStatus }: { status: EngineStatus; onDone: () => void; onStatus: (s: EngineStatus) => void }) {
  const fresh = !status.installed;
  const [s, setS] = useState<Settings>(fresh ? { ...status.settings, motor: 'moe' } : status.settings);
  const [items, setItems] = useState<RouteItem[]>(() => routeItems(status.gpus, status.settings.routes));
  const [cache, setCache] = useState<string[]>(status.cacheCards ?? []);
  const [move, setMove] = useState<string[]>(() => (fresh ? status.others.filter((o) => !o.cpuOnly).map((o) => o.id) : []));
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setS((x) => ({ ...x, [k]: v }));
  const installing = status.job?.state === 'running';

  const submit = async () => {
    const routes = items.filter((i) => i.on).map((i) => i.route);
    if (!routes.length) return toast('Pick at least one card, or the CPU');
    setBusy(true);
    try {
      const settings = { ...s, routes, moeCards: cache };
      if (fresh) {
        await api(`${PATH}/install`, { body: { settings, move } });
        onStatus(await loadEngine());
      } else if (s.motor === 'chonk' && !status.chonk) {
        await api(PATH, { method: 'PUT', body: { ...settings, motor: status.settings.motor, on: status.settings.on } });
        await api(`${PATH}/install`, { body: { what: 'chonk' } });
        onStatus(await loadEngine());
      } else {
        onStatus(await api<EngineStatus>(PATH, { method: 'PUT', body: { ...settings, on: status.settings.on } }));
        toast('Saved', 'ok');
        onDone();
      }
    } catch {
      // api() already showed the reason
    } finally {
      setBusy(false);
    }
  };

  if (installing)
    return (
      <div className="space-y-3">
        <Progress job={status.job!} />
        <p className="text-xs text-slate-500">You can close this: it goes on in the background.</p>
        <button className="btn-ghost" onClick={() => api(`${PATH}/cancel`, { method: 'POST' }).catch(() => {})}>
          Cancel
        </button>
      </div>
    );

  return (
    <div className="space-y-5">
      {status.job?.state === 'error' && <p className="rounded-md border border-red-900 bg-red-950/30 p-2 text-sm text-red-300">{status.job.error}</p>}

      <section className="space-y-2">
        <h4 className="font-medium">GPU routing: which cards, and in which order?</h4>
        <p className="rounded-md border border-indigo-900/70 bg-indigo-950/30 p-2 text-xs text-slate-300">
          <b>The order matters.</b> Number 1 is always tried first. A model goes to number 2 only when number 1 has no room for it, and so on. So put your fastest card on top and the CPU at the bottom. When
          number 1 gets free, a model that waits elsewhere moves back to it.
        </p>
        <ol className="space-y-1">
          {items.map((it, i) => (
            <li key={it.route} className={`flex items-center gap-2 rounded-md border border-[#30363d] bg-[#0d1117] px-2 py-1.5 text-sm ${it.on ? '' : 'opacity-60'}`}>
              <span className="w-5 shrink-0 text-center font-semibold text-indigo-300">{it.on ? items.slice(0, i + 1).filter((x) => x.on).length : '–'}</span>
              <label className="flex min-w-0 flex-1 items-center gap-2">
                <input type="checkbox" checked={it.on} onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, on: e.target.checked } : x)))} />
                <span className="min-w-0">
                  <span className={it.missing ? 'text-amber-300' : 'text-slate-200'}>{it.label}</span>
                  <span className="block truncate text-xs text-slate-500">{it.hint}</span>
                </span>
              </label>
              <button type="button" className="btn-ghost px-2 py-0.5" aria-label={`${it.label} earlier`} disabled={i === 0} onClick={() => setItems(moveItem(items, i, -1))}>
                ↑
              </button>
              <button type="button" className="btn-ghost px-2 py-0.5" aria-label={`${it.label} later`} disabled={i === items.length - 1} onClick={() => setItems(moveItem(items, i, 1))}>
                ↓
              </button>
            </li>
          ))}
        </ol>
        <GpuHelp none={!status.gpus.length} />
      </section>

      <section className="space-y-2">
        <h4 className="font-medium">Engine</h4>
        {s.motor !== 'standard' && status.gpus.length > 0 && (
          <div className="space-y-1 rounded-md border border-[#30363d] p-2 text-sm">
            <p className="text-xs text-slate-400">Cards with the MoE cache. Only on a card in a wide slot: on a slot with few lanes it is slower than without. The other cards run as standard Ollama.</p>
            {status.gpus.map((g) => (
              <label key={g.uuid} className="flex items-center gap-2">
                <input type="checkbox" checked={cache.includes(g.uuid)} onChange={(e) => setCache(e.target.checked ? [...cache, g.uuid] : cache.filter((x) => x !== g.uuid))} />
                <span>{g.name}</span>
                {g.lanes !== undefined && <span className={`text-xs ${g.lanes < 8 ? 'text-amber-300' : 'text-slate-500'}`}>{g.lanes} lanes{g.lanes < 8 && ': slower with the cache'}</span>}
              </label>
            ))}
          </div>
        )}
        {MOTORS.map((m) => (
          <label key={m.id} className={`flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-sm ${s.motor === m.id ? 'border-indigo-500 bg-indigo-950/20' : 'border-[#30363d]'}`}>
            <input type="radio" name="motor" className="mt-1" checked={s.motor === m.id} onChange={() => set('motor', m.id)} />
            <span>
              <span className="text-slate-200">{m.name}</span>
              {m.id === 'moe' && <span className="ml-2 rounded bg-emerald-900/50 px-1.5 text-xs text-emerald-300">recommended</span>}
              <span className="block text-xs text-slate-500">{m.text}</span>
            </span>
          </label>
        ))}
      </section>

      <section className="space-y-2">
        <h4 className="font-medium">Limits</h4>
        <div className="grid gap-3 sm:grid-cols-2">
          <Num label="CPU threads" hint={`0 = all ${status.cpus}`} value={s.cpuCores} max={status.cpus} onChange={(n) => set('cpuCores', n)} />
          <Num label="RAM for models (GB)" hint="0 = no limit. A model that goes over it is unloaded" value={s.ramGb} max={4096} onChange={(n) => set('ramGb', n)} />
          <Num label="Keep free on every card (GB)" hint="For other programs, like ComfyUI or video" value={s.keepFreeGb} max={200} onChange={(n) => set('keepFreeGb', n)} />
          <Num label="Keep a model loaded (minutes)" hint="After its last answer" value={s.keepAliveMin} max={1440} onChange={(n) => set('keepAliveMin', n)} />
        </div>
      </section>

      {fresh && status.others.length > 0 && (
        <section className="space-y-1">
          <h4 className="font-medium">Use it instead of</h4>
          {status.others.map((o) => (
            <label key={o.id} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={move.includes(o.id)} onChange={(e) => setMove(e.target.checked ? [...move, o.id] : move.filter((x) => x !== o.id))} />
              <span>{o.name}</span>
              <span className="truncate text-xs text-slate-500">{o.baseUrl}</span>
            </label>
          ))}
          <p className="text-xs text-slate-500">Your chats, workflows and settings go along. The other Ollama is not stopped or removed, and you can go back.</p>
        </section>
      )}

      <details className="text-sm" open={!status.models}>
        <summary className="cursor-pointer text-slate-300">Model folder and more</summary>
        <div className="mt-2 space-y-3">
          <label className="block">
            <span className="text-slate-200">Model folder</span>
            <input className="input mt-1 w-full py-1" value={s.modelsDir} onChange={(e) => set('modelsDir', e.target.value)} />
            <span className={`mt-0.5 block text-xs ${status.models ? 'text-emerald-400' : 'text-slate-500'}`}>
              {status.models ? `${status.models} models found: nothing to download again. ` : 'No models in it yet. '}
              {!status.mapped && 'To share the models of an Ollama you already have: add its folder (like /mnt/user/appdata/ollama) to the HiveMind container as /ollama.'}
            </span>
          </label>
          <label className="block">
            <span className="text-slate-200">Memory for long chats</span>
            <select className="input mt-1 w-full py-1" value={s.kvCache} onChange={(e) => set('kvCache', e.target.value as Settings['kvCache'])}>
              <option value="f16">Full size</option>
              <option value="q8_0">Half (hardly any difference)</option>
              <option value="q4_0">A quarter (answers can get a little worse)</option>
            </select>
          </label>
          <label className="block">
            <span className="text-slate-200">Port</span>
            <input className="input mt-1 w-full py-1" type="number" value={s.port} onChange={(e) => set('port', Number(e.target.value) || s.port)} />
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={s.openToOthers} onChange={(e) => set('openToOthers', e.target.checked)} />
            <span>
              Other apps may use it too
              <span className="block text-xs text-slate-500">Also add this port to the HiveMind container. Ollama has no password: everyone on your network can then use it.</span>
            </span>
          </label>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3 border-t border-[#30363d] pt-3">
        <button className="btn" disabled={busy} onClick={submit}>
          {busy ? '…' : fresh ? 'Install and start' : s.motor === 'chonk' && !status.chonk ? 'Save and download chonk.cpp' : 'Save'}
        </button>
        <span className="text-xs text-slate-500">{fresh ? `Downloads Ollama ${status.latest ?? ''} (about 1.8 GB)` : 'A running engine starts again with the new settings'}</span>
      </div>
    </div>
  );
}

function GpuHelp({ none }: { none: boolean }) {
  return (
    <details className="text-xs text-slate-400" open={none}>
      <summary className={`cursor-pointer ${none ? 'text-amber-300' : ''}`}>{none ? 'HiveMind sees no graphics card. How to add one' : 'Is a card missing?'}</summary>
      <div className="mt-1 space-y-1">
        <p>The container must get the card first. On Unraid: Docker → HiveMind → Edit → Advanced view → Extra Parameters:</p>
        <p>
          <code className="rounded bg-[#0d1117] px-1">--gpus=all</code> for every card, or <code className="rounded bg-[#0d1117] px-1">--gpus &apos;&quot;device=0,1&quot;&apos;</code> for the cards you name
          (numbers from <code>nvidia-smi</code>).
        </p>
        <p>Then Apply, and open this again. It needs an NVIDIA card and the Nvidia Driver plugin.</p>
      </div>
    </details>
  );
}

/** On the Ollama card: what runs inside HiveMind, with start, stop, settings and update. */
export function EnginePanel({ status, onStatus, onChanged, onSettings }: { status: EngineStatus; onStatus: (s: EngineStatus) => void; onChanged: () => void; onSettings: () => void }) {
  const [busy, setBusy] = useState(false);
  const installing = status.job?.state === 'running';
  const running = status.state === 'running';
  const act = async (f: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await f();
    } catch {
      // api() already showed the reason
    } finally {
      onStatus(await loadEngine().catch(() => status));
      onChanged();
      setBusy(false);
    }
  };
  const names = routeItems(status.gpus, status.settings.routes).filter((r) => r.on);
  return (
    <div className="space-y-2 rounded-md border border-indigo-900/70 bg-indigo-950/20 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`h-2 w-2 rounded-full ${running ? 'bg-emerald-400' : status.state === 'failed' ? 'bg-red-500' : status.state === 'starting' ? 'bg-amber-400' : 'bg-slate-600'}`} />
        <span className="font-medium">Ollama in HiveMind</span>
        <span className="rounded bg-indigo-900/60 px-1.5 text-xs text-indigo-200" title="HiveMind picks the card for every model, in the order you set">
          GPU routing
        </span>
        <span className="text-xs text-slate-400">
          {status.installed ?? 'not installed yet'} · {status.state === 'failed' ? 'does not start' : status.state}
        </span>
      </div>
      {installing && <Progress job={status.job!} />}
      {status.job?.state === 'error' && <p className="text-xs text-red-400">{status.job.error}</p>}
      {status.state === 'failed' && <p className="text-xs text-red-400">{status.why}</p>}
      {status.installed && (
        <>
          <p className="text-xs text-slate-400">
            {MOTORS.find((m) => m.id === status.settings.motor)?.name} · tries {names.map((n, i) => `${i + 1}. ${n.label}`).join(' → ')}
          </p>
          <div className="flex flex-wrap gap-1">
            <button className="btn-ghost" disabled={busy || installing} onClick={() => act(() => api(PATH, { method: 'PUT', body: { on: !(running || status.state === 'starting') } }))}>
              {busy ? '…' : running || status.state === 'starting' ? 'Stop' : 'Start'}
            </button>
            <button className="btn-ghost" onClick={onSettings}>
              Settings
            </button>
            {status.latest && status.latest !== status.installed && (
              <button className="btn-ghost text-indigo-300" disabled={busy || installing} onClick={() => act(() => api(`${PATH}/install`, { method: 'POST', body: {} }))}>
                Update to {status.latest}
              </button>
            )}
            {Object.keys(status.replaced).length > 0 && (
              <button className="btn-ghost" disabled={busy} onClick={() => act(() => api(`${PATH}/use`, { body: { back: true } }))}>
                Back to the old Ollama
              </button>
            )}
            {!Object.keys(status.replaced).length && status.others.some((o) => !o.cpuOnly) && (
              <button className="btn-ghost" disabled={busy} onClick={() => act(() => api(`${PATH}/use`, { body: { move: status.others.filter((o) => !o.cpuOnly).map((o) => o.id) } }))}>
                Use instead of {status.others.find((o) => !o.cpuOnly)!.name}
              </button>
            )}
            <button
              className="btn-ghost ml-auto text-red-400"
              disabled={busy || installing}
              onClick={() => confirm('Remove Ollama from HiveMind? Your models stay. Providers that were moved go back to their old address.') && void act(() => api(PATH, { method: 'DELETE' }))}
            >
              Uninstall
            </button>
          </div>
        </>
      )}
      {status.installed && running && (
        <div className="space-y-1 text-xs text-slate-400">
          <p>
            <span className="text-slate-300">Runs here:</span> the chat models on the GPUs
            {status.cpuSide && <> · the CPU-only models</>}
            {status.decisions ? <> · the decision models{status.decisions.cpuOnly ? ' (on the CPU)' : ''}</> : <> · <span className="text-amber-300">decision models still elsewhere</span></>}
          </p>
          {status.cpuSide && <CpuModels status={status} onStatus={onStatus} onChanged={onChanged} />}
        </div>
      )}
      {status.log && (
        <details className="text-xs">
          <summary className="cursor-pointer text-slate-500">Log</summary>
          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-[#0d1117] p-2 text-[11px] text-slate-400">{status.log}</pre>
        </details>
      )}
    </div>
  );
}

/** The set-up the first time, the settings after that. */
/** The CPU side of the one Ollama: a tick per model. Those models never touch a GPU and say "· CPU only" everywhere. */
function CpuModels({ status, onStatus, onChanged }: { status: EngineStatus; onStatus: (s: EngineStatus) => void; onChanged: () => void }) {
  const picked = new Set(status.settings.cpuModels ?? []);
  const [find, setFind] = useState('');
  const save = async (next: Set<string>) => {
    try {
      onStatus(await api<EngineStatus>(`${PATH}/cpu-models`, { method: 'PUT', body: { models: [...next] } }));
      onChanged();
    } catch {
      // api() already showed the reason
    }
  };
  const list = (status.chatModels ?? []).filter((m) => m.toLowerCase().includes(find.toLowerCase()));
  return (
    <details>
      <summary className="cursor-pointer">
        <span className="rounded bg-amber-900/50 px-1.5 text-amber-200">CPU only</span> {picked.size ? `${picked.size} model${picked.size > 1 ? 's' : ''}` : 'only the desk model'} — pick which models run on the processor
      </summary>
      <div className="mt-1 space-y-1 rounded border border-slate-800 p-2">
        <p>
          A ticked model runs on the processor only: it never waits for a GPU and never pushes a chat model off one, but it is
          much slower. It shows as <span className="text-amber-200">“· CPU only”</span> in every model list (provider “{status.cpuSide!.name}”). The desk
          model always runs here. Unticked models use the GPUs in the order above.
        </p>
        <input className="input w-full text-xs" placeholder="Find a model" value={find} onChange={(e) => setFind(e.target.value)} />
        <div className="max-h-56 overflow-auto">
          {list.map((m) => (
            <label key={m} className="flex items-center gap-2 py-0.5">
              <input
                type="checkbox"
                checked={picked.has(m)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(m);
                  else next.delete(m);
                  void save(next);
                }}
              />
              <span className={picked.has(m) ? 'text-amber-200' : ''}>{m}</span>
            </label>
          ))}
        </div>
      </div>
    </details>
  );
}

export function EngineDialog({ status, onStatus, onClose, onChanged }: { status: EngineStatus; onStatus: (s: EngineStatus) => void; onClose: () => void; onChanged: () => void }) {
  return (
    <Dialog title={status.installed ? 'Ollama in HiveMind' : 'Install Ollama in HiveMind'} onClose={onClose} wide>
      <EngineForm
        status={status}
        onStatus={onStatus}
        onDone={() => {
          onChanged();
          onClose();
        }}
      />
    </Dialog>
  );
}

const DECISION_MODELS: { id: string; text: string }[] = [
  { id: 'kev:0.8b-q8_0', text: 'Very small (about 1 GB): fine on the CPU' },
  { id: 'd1:3b', text: '3.7 GB, also judges pictures' },
  { id: 'tev1:4b', text: '4.4 GB, fast' },
  { id: 'nimble:9b', text: '9.3 GB, for text' },
  { id: 'clef-flash:9b', text: '11 GB, also judges pictures' },
];

/** Decision models on the Ollama inside HiveMind: where they run, and which one to download. */
export function DecisionDialog({ status, onClose, onChanged }: { status: EngineStatus; onClose: () => void; onChanged: () => void }) {
  const have = status.decisionModels;
  const [cpuOnly, setCpuOnly] = useState(!!status.decisions?.cpuOnly);
  const [model, setModel] = useState(have.length ? '' : 'tev1:4b');
  const [busy, setBusy] = useState(false);
  const known = (id: string) => have.some((h) => h === id || (h.endsWith(':latest') && id.startsWith(`${h.slice(0, -7)}:`)));
  const save = async () => {
    setBusy(true);
    try {
      const r = await api<{ ollamaId: string }>(`${PATH}/decisions`, { body: { cpuOnly } });
      if (model) await api(`/api/ollama/${r.ollamaId}/pull`, { body: { model } });
      toast(model ? `${model} is downloading: see Models for the progress` : 'Decision models run in HiveMind now', 'ok');
      onChanged();
      onClose();
    } catch {
      // api() already showed the reason
      setBusy(false);
    }
  };
  const pick = (on: boolean) => `flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-sm ${on ? 'border-indigo-500 bg-indigo-950/20' : 'border-[#30363d]'}`;
  return (
    <Dialog title="Decision models in HiveMind" onClose={onClose}>
      <section className="space-y-2">
        <h4 className="font-medium">Where do they run?</h4>
        <label className={pick(!cpuOnly)}>
          <input type="radio" name="dec-where" className="mt-1" checked={!cpuOnly} onChange={() => setCpuOnly(false)} />
          <span>
            On your cards
            <span className="block text-xs text-slate-500">
              In the order of Ollama in HiveMind:{' '}
              {routeItems(status.gpus, status.settings.routes)
                .filter((r) => r.on)
                .map((r, i) => `${i + 1}. ${r.label}`)
                .join(' → ')}
            </span>
          </span>
        </label>
        <label className={pick(cpuOnly)}>
          <input type="radio" name="dec-where" className="mt-1" checked={cpuOnly} onChange={() => setCpuOnly(true)} />
          <span>
            On the CPU
            <span className="block text-xs text-slate-500">Slower, but never waits for a busy card. Pick a small model</span>
          </span>
        </label>
      </section>
      <section className="space-y-2">
        <h4 className="font-medium">Which model?</h4>
        {have.length > 0 && (
          <label className={pick(!model)}>
            <input type="radio" name="dec-model" className="mt-1" checked={!model} onChange={() => setModel('')} />
            <span>
              Use what is there
              <span className="block text-xs text-slate-500">{have.join(', ')}</span>
            </span>
          </label>
        )}
        {DECISION_MODELS.filter((m) => !known(m.id)).map((m) => (
          <label key={m.id} className={pick(model === m.id)}>
            <input type="radio" name="dec-model" className="mt-1" checked={model === m.id} onChange={() => setModel(m.id)} />
            <span>
              Download {m.id}
              <span className="block text-xs text-slate-500">{m.text}</span>
            </span>
          </label>
        ))}
      </section>
      <button className="btn" disabled={busy || status.state !== 'running'} onClick={save}>
        {busy ? '…' : model ? 'Download and use' : 'Use in HiveMind'}
      </button>
      {status.state !== 'running' && <p className="text-xs text-amber-300">Ollama in HiveMind is not running: start it on the Ollama card first.</p>}
    </Dialog>
  );
}
