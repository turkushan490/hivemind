import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Select } from '../components/Select';
import { toast } from '../notify';
import { useStored } from '../stored';
import { useUnlock } from '../unlock';

/**
 * R100: Lab → Build an AI. 1) any model on this server, with an honest "fits / needs a bigger GPU"; 2) the data:
 * chats, memory, bots, apps (API tokens) and datasets, ticked one by one (hidden chats only after the PIN);
 * 3) what it should get better at. Preview, then train on this server's GPU. No cloud, no recommendations.
 */

interface BuildModel {
  model: string;
  label: string;
  providerId: string;
  params?: number;
  ok: boolean;
  needGb: number;
  why?: string;
}
interface Models {
  hardware: { gpuGb: number; ramGb: number };
  targets: { id: string; name: string }[];
  goals: Record<string, string>;
  models: BuildModel[];
}
interface Resolved {
  repo?: string;
  via?: string;
  params?: number;
  ok: boolean;
  load4bit: boolean;
  needGb: number;
  secPerStep: number;
  why?: string;
}
interface Sources {
  unlocked: boolean;
  chats: { id: string; title: string; hidden: boolean; turns: number; updatedAt: string }[];
  memory: { key: string; entries: number }[];
  bots: { character: string; turns: number; hidden: boolean }[];
  apps: { source: string; runs: number }[];
  datasets: { id: string; name: string; kind: string; items: number }[];
}
interface Preview {
  examples: number;
  samples: { input: string; output: string }[];
  skipped: Record<string, number>;
  system?: string;
}
type Pick = { chats: string[]; memoryKeys: string[]; bots: string[]; apps: string[]; datasets: string[] };
const EMPTY: Pick = { chats: [], memoryKeys: [], bots: [], apps: [], datasets: [] };

const GOAL_LABEL: Record<string, string> = {
  style: 'Talk the way I like (style, character)',
  knowledge: 'Know things about me and my projects',
  hivemind: 'HiveMind tasks (tools, planning, deciding)',
  code: 'Program the way I want',
  prompts: 'Write good prompts',
};

const today = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');
const dur = (s: number) => (s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-indigo-500/25 text-xs font-semibold text-indigo-100">{n}</span>
        <span className="font-semibold">{title}</span>
      </div>
      <div className="space-y-2 pl-8">{children}</div>
    </section>
  );
}

/** A searchable list of checkboxes. */
function PickList<T>({ items, keyOf, label, picked, onToggle, empty }: { items: T[]; keyOf: (t: T) => string; label: (t: T) => string; picked: string[]; onToggle: (k: string) => void; empty: string }) {
  const [q, setQ] = useState('');
  if (!items.length) return <p className="text-xs text-slate-500">{empty}</p>;
  const shown = items.filter((t) => !q || label(t).toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="space-y-1">
      {items.length > 6 && <input className="input py-1 text-xs" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />}
      <div className="max-h-48 space-y-0.5 overflow-auto rounded border border-[#30363d] p-1">
        {shown.map((t) => {
          const k = keyOf(t);
          return (
            <label key={k} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-[#161b22]">
              <input type="checkbox" checked={picked.includes(k)} onChange={() => onToggle(k)} />
              <span className="min-w-0 flex-1 truncate">{label(t)}</span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

export function BuildAI({ active, onStarted }: { active: boolean; onStarted: () => void }) {
  const unlock = useUnlock();
  const [models, setModels] = useState<Models | null>(null);
  const [model, setModel] = useStored('lab.build.model', '');
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [resolving, setResolving] = useState(false);
  const [sources, setSources] = useState<Sources | null>(null);
  const [pick, setPick] = useState<Pick>(EMPTY);
  const [tab, setTab] = useState<keyof Pick>('chats');
  const [goals, setGoals] = useStored<string[]>('lab.build.goals', ['style']);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState('');
  const [target, setTarget] = useStored('lab.build.target', '');
  const [nightly, setNightly] = useStored('lab.build.nightly', false);
  const [epochs, setEpochs] = useStored('lab.build.epochs', 2);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!active) return;
    api<Models>('/api/lab/build/models', { quiet: true }).then(setModels).catch(() => {});
  }, [active]);
  // Hidden chats appear and go with the PIN lock.
  useEffect(() => {
    if (!active) return;
    api<Sources>('/api/lab/build/sources', { quiet: true }).then(setSources).catch(() => {});
  }, [active, unlock.unlocked]);
  const chosen = models?.models.find((m) => m.model === model);
  useEffect(() => {
    setResolved(null);
    if (!chosen) return;
    setResolving(true);
    api<Resolved>(`/api/lab/build/resolve?model=${encodeURIComponent(chosen.model)}${chosen.params ? `&params=${chosen.params}` : ''}`, { quiet: true })
      .then(setResolved)
      .catch((e: Error) => setResolved({ ok: false, load4bit: true, needGb: 0, secPerStep: 0, why: e.message }))
      .finally(() => setResolving(false));
  }, [chosen?.model]);
  useEffect(() => setPreview(null), [pick, goals]);

  const total = useMemo(() => Object.values(pick).reduce((n, l) => n + l.length, 0), [pick]);
  const toggle = (k: keyof Pick) => (v: string) => setPick((p) => ({ ...p, [k]: p[k].includes(v) ? p[k].filter((x) => x !== v) : [...p[k], v] }));
  const targetId = models?.targets.some((t) => t.id === target) ? target : models?.targets[0]?.id;
  const shownName = name || `${(model.split('/').pop() ?? 'my-ai').split(':')[0].toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'my-ai'}-trained:${today()}`;

  const doPreview = async () => {
    setBusy(true);
    try {
      setPreview(await api<Preview>('/api/lab/build/preview', { body: { pick, goals } }));
    } catch {
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    if (!chosen) return;
    setBusy(true);
    try {
      const r = await api<{ examples: number; base: string }>('/api/lab/build/start', {
        body: { model: chosen.model, params: chosen.params, name: shownName, providerId: targetId, pick, goals, nightly, epochs },
      });
      toast(`Training ${shownName}: ${r.examples} examples on ${r.base}`, 'ok');
      setPick(EMPTY);
      setName('');
      onStarted();
    } catch {
    } finally {
      setBusy(false);
    }
  };

  if (!models || !sources) return <div className="card text-sm text-slate-400">Loading…</div>;
  const steps = preview ? Math.ceil(preview.examples / 4) * epochs : 0;
  const blocked = !chosen
    ? 'Pick a model (step 1)'
    : resolving
      ? 'Looking up the model…'
      : !resolved?.ok
        ? (resolved?.why ?? 'This model cannot be trained here')
        : !total
          ? 'Pick what it learns from (step 2)'
          : !preview
            ? 'Preview first'
            : preview.examples === 0
              ? 'Nothing to learn from in what you picked'
              : !targetId
                ? 'Add an Ollama server first (Settings → Providers)'
                : undefined;

  const count = (k: keyof Pick) => (pick[k].length ? ` (${pick[k].length})` : '');
  const TABS: Record<keyof Pick, string> = {
    chats: `Chats${count('chats')}`,
    memoryKeys: `Memory${count('memoryKeys')}`,
    bots: `Bots${count('bots')}`,
    apps: `Apps / API${count('apps')}`,
    datasets: `Files & datasets${count('datasets')}`,
  };

  return (
    <div className="card space-y-5">
      <div>
        <h3 className="font-semibold">Build an AI</h3>
        <p className="text-xs text-slate-400">Take any model on this server and teach it from your own chats, memory, bots and apps. It comes back in Ollama under its own name; the original stays.</p>
      </div>

      <Step n={1} title="The model">
        <Select className="input py-1 text-sm" value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">Pick a model…</option>
          {models.models.map((m) => (
            <option key={m.model} value={m.model}>
              {`${m.ok ? '✅' : '⛔'} ${m.label}${m.ok ? '' : ` — needs ~${m.needGb} GB GPU`}`}
            </option>
          ))}
        </Select>
        <p className="text-[11px] text-slate-500">
          Training runs on one GPU ({models.hardware.gpuGb} GB here) and can&apos;t use RAM. ⛔ models need a bigger GPU: they stay in the list and work once one is in.
        </p>
        {chosen && (
          <div className={`rounded-md border p-2 text-xs ${resolved?.ok ? 'border-emerald-800/60 bg-emerald-950/20' : 'border-amber-800/60 bg-amber-950/20'}`}>
            {resolving ? (
              <span className="text-slate-400">Finding its original on Hugging Face…</span>
            ) : resolved?.repo ? (
              <>
                <div>
                  Trains <span className="font-mono">{resolved.repo}</span> <span className="text-slate-500">({resolved.via})</span>
                </div>
                <div className={resolved.ok ? 'text-emerald-300' : 'text-amber-300'}>
                  {resolved.ok ? `Fits: about ${resolved.needGb} GB, ${resolved.load4bit ? '4-bit (QLoRA)' : '16-bit LoRA'}` : resolved.why}
                </div>
              </>
            ) : (
              <span className="text-amber-300">{resolved?.why ?? 'No original found'}</span>
            )}
          </div>
        )}
      </Step>

      <Step n={2} title="What it learns from">
        <nav className="flex flex-wrap gap-1">
          {(Object.keys(TABS) as (keyof Pick)[]).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={`rounded-md px-2 py-0.5 text-xs ${tab === t ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-white'}`}>
              {TABS[t]}
            </button>
          ))}
        </nav>
        {tab === 'chats' && (
          <>
            <PickList items={sources.chats} keyOf={(c) => c.id} label={(c) => `${c.hidden ? '🔓 ' : ''}${c.title} · ${c.turns} answers`} picked={pick.chats} onToggle={toggle('chats')} empty="No chats yet." />
            {!sources.unlocked && <p className="text-[11px] text-slate-500">Hidden chats show up here after you unlock with your PIN.</p>}
          </>
        )}
        {tab === 'memoryKeys' && (
          <PickList items={sources.memory} keyOf={(m) => m.key} label={(m) => `${m.key} · ${m.entries} entries`} picked={pick.memoryKeys} onToggle={toggle('memoryKeys')} empty="No memory yet." />
        )}
        {tab === 'bots' && (
          <PickList
            items={sources.bots}
            keyOf={(b) => b.character}
            label={(b) => `${b.hidden ? '🔓 ' : ''}${b.character} · ${b.turns} answers`}
            picked={pick.bots}
            onToggle={toggle('bots')}
            empty="No bot conversations yet (HiveBot)."
          />
        )}
        {tab === 'apps' && (
          <PickList
            items={sources.apps}
            keyOf={(a) => a.source}
            label={(a) => `${a.source} · ${a.runs} answers`}
            picked={pick.apps}
            onToggle={toggle('apps')}
            empty="No app has asked HiveMind anything over the API yet (e.g. DungeonMind with its token)."
          />
        )}
        {tab === 'datasets' && (
          <>
            <PickList items={sources.datasets} keyOf={(d) => d.id} label={(d) => `${d.name} · ${d.items} examples`} picked={pick.datasets} onToggle={toggle('datasets')} empty="No text datasets yet." />
            <p className="text-[11px] text-slate-500">Upload files (txt, jsonl, csv), import from Hugging Face or collect 👍 answers in the Datasets tab; they show up here.</p>
          </>
        )}
      </Step>

      <Step n={3} title="What it should get better at">
        <div className="grid gap-1 sm:grid-cols-2">
          {Object.keys(models.goals).map((g) => (
            <label key={g} className="flex items-center gap-2 text-xs" title={models.goals[g]}>
              <input type="checkbox" checked={goals.includes(g)} onChange={() => setGoals(goals.includes(g) ? goals.filter((x) => x !== g) : [...goals, g])} />
              {GOAL_LABEL[g] ?? g}
            </label>
          ))}
        </div>
      </Step>

      <Step n={4} title="Check and start">
        <button className="btn-ghost w-full text-sm" disabled={busy || !total} onClick={doPreview}>
          {`Preview the examples${total ? ` (${total} picked)` : ''}`}
        </button>
        {preview && (
          <div className="space-y-1 rounded-md border border-[#30363d] p-2 text-xs">
            <div>
              <span className="font-semibold">{preview.examples}</span> examples
              {Object.entries(preview.skipped)
                .filter(([, n]) => n)
                .map(([k, n]) => (
                  <span key={k} className="text-slate-500">
                    {` · ${n} left out (${k === 'empty_or_error' ? 'empty or error' : k === 'hidden_locked' ? 'hidden, locked' : 'duplicate'})`}
                  </span>
                ))}
              {preview.examples > 0 && preview.examples < 20 && <span className="text-amber-300"> · few: it learns little (a few hundred is better)</span>}
            </div>
            {preview.samples.map((s, i) => (
              <details key={i}>
                <summary className="cursor-pointer truncate text-slate-400">{s.input.slice(-120)}</summary>
                <div className="whitespace-pre-wrap text-emerald-200/90">{s.output}</div>
              </details>
            ))}
            {resolved?.ok && steps > 0 && <div className="text-slate-400">About {dur(steps * resolved.secPerStep + 900)} of training, plus the first download of the model.</div>}
          </div>
        )}
        <div className="grid grid-cols-2 gap-2 text-xs">
          <label className="space-y-1">
            <span className="text-slate-400">New name</span>
            <input className="input py-1 text-xs" value={shownName} onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '-'))} />
          </label>
          <label className="space-y-1">
            <span className="text-slate-400">Put it on</span>
            <Select className="input py-1 text-xs" value={targetId ?? ''} onChange={(e) => setTarget(e.target.value)}>
              {models.targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          </label>
          <label className="col-span-2 space-y-1">
            <span className="text-slate-400">Rounds over the data (epochs): {epochs}</span>
            <input type="range" className="w-full" min={1} max={5} value={epochs} onChange={(e) => setEpochs(Number(e.target.value))} />
          </label>
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-300">
          <input type="checkbox" checked={nightly} onChange={(e) => setNightly(e.target.checked)} /> Only in the training window (Settings → ⏰ Timers): it waits and pauses outside it
        </label>
        <button className="btn w-full" disabled={busy || !!blocked} onClick={start}>
          {busy && preview ? 'Starting…' : (blocked ?? `Build ${shownName}`)}
        </button>
        <p className="text-[11px] text-slate-500">While it trains, chats and pictures on that GPU wait. ⏸ Pause any time: it saves a checkpoint and gives the GPU back.</p>
      </Step>
    </div>
  );
}
