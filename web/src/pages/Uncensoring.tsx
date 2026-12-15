import { Select } from '../components/Select';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { forgetV1Items } from '../chat/AttachMenu';
import { createChat, patchChat } from '../chat/chatApi';
import { toast } from '../notify';

/** A model the dropdown offers (GET /api/heretic/sources). */
interface Source {
  model: string;
  label: string;
  kind: 'ollama' | 'hf';
  providerId?: string;
  params?: number;
  name: string;
  ok: boolean;
  fourBit: boolean;
  why?: string;
}
/** The safetensors repo Heretic will use for it (GET /api/heretic/resolve). */
interface Resolved {
  repo?: string;
  via?: string;
  params?: number;
  gated?: boolean;
  why?: string;
  name: string;
  ok: boolean;
  fourBit: boolean;
  /** R99: 4-bit must fit on the GPUs alone; false = only full precision (in RAM, slow). */
  fourBitFits?: boolean;
  needGb: number;
}
interface Job {
  id: string;
  model: string;
  source?: string;
  via?: string;
  name: string;
  providerId: string;
  state: string;
  note: string;
  trial?: number;
  trials: number;
  error?: string;
  createdAt: string;
  endedAt?: string;
  /** R96: only works in these hours (unset: any time). */
  hours?: { start: string; end: string };
  pausedWhy?: string;
  heldByUser?: boolean;
  progress: { pct: number; step?: string; elapsedSec?: number; etaSec?: number };
}

const ACTIVE = ['waiting', 'running', 'paused', 'converting', 'importing'];
const NAME = /^[a-z0-9][a-z0-9._-]{0,60}(:[a-z0-9][a-z0-9._-]{0,40})?$/;

const duration = (s?: number) => {
  if (s === undefined) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min` : `${s} s`;
};
/** R96: "any time" or a from–to window (local time, may cross midnight). */
function HoursPicker({ value, onChange }: { value?: { start: string; end: string }; onChange: (h: { start: string; end: string } | undefined) => void }) {
  const h = value ?? { start: '22:00', end: '07:00' };
  return (
    <span className="flex flex-wrap items-center gap-1">
      <label className="flex items-center gap-1" title="Only use the GPU between these times (e.g. at night). Outside them it pauses and goes on by itself.">
        <input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked ? h : undefined)} /> Only between
      </label>
      <input type="time" className="input w-28" disabled={!value} value={h.start} onChange={(e) => e.target.value && onChange({ ...h, start: e.target.value })} aria-label="From" />
      and
      <input type="time" className="input w-28" disabled={!value} value={h.end} onChange={(e) => e.target.value && onChange({ ...h, end: e.target.value })} aria-label="Until" />
    </span>
  );
}

const billions = (n?: number) => (n ? `${(n / 1e9).toFixed(n < 10e9 ? 1 : 0)}B` : '');

/** Open the Chat tab on a new chat with this model pinned. */
async function openInChat(providerId: string, name: string) {
  const chat = await createChat('chat', 'locked');
  await patchChat(chat.id, { title: `Chat with ${name}`, attachments: [{ kind: 'model', id: `${providerId}/${name}`, name }] });
  try {
    localStorage.setItem('hm.chatv2.current', JSON.stringify(chat.id));
  } catch {}
  window.dispatchEvent(new CustomEvent('hm:open-chat', { detail: { id: chat.id } }));
}

/**
 * Models → "Uncensoring models": pick a model on this server, see the Hugging Face (safetensors) model Heretic will use
 * and whether it fits, start; follow the running job (progress, step, elapsed, ETA, log, cancel); use the result.
 */
export function Uncensoring({ active }: { active: boolean }) {
  const [info, setInfo] = useState<{ available: { ok: boolean; why?: string }; jobs: Job[] }>();
  const [list, setList] = useState<{ hardware: { vramGb: number; ramGb: number }; targets: { id: string; name: string }[]; sources: Source[] }>();
  const [pick, setPick] = useState('');
  const [resolved, setResolved] = useState<Resolved | 'busy'>();
  const [name, setName] = useState('');
  const [target, setTarget] = useState('');
  const [trials, setTrials] = useState(100);
  const [fourBit, setFourBit] = useState(false);
  const [hours, setHours] = useState<{ start: string; end: string }>();
  const [busy, setBusy] = useState(false);
  const wasActive = useRef(new Set<string>());

  const loadSources = () => api<typeof list>('/api/heretic/sources', { quiet: true }).then(setList, () => {});
  const load = () =>
    api<NonNullable<typeof info>>('/api/heretic', { quiet: true }).then(
      (i) => {
        setInfo(i);
        // A job that just finished: its model is in Ollama now, so the model pickers fetch their lists again.
        if (i.jobs.some((j) => j.state === 'done' && wasActive.current.has(j.id))) {
          forgetV1Items();
          window.dispatchEvent(new Event('hm:models-changed'));
          void loadSources();
        }
        wasActive.current = new Set(i.jobs.filter((j) => ACTIVE.includes(j.state)).map((j) => j.id));
      },
      () => setInfo(undefined),
    );
  useEffect(() => {
    if (!active) return;
    void load();
    void loadSources();
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const source = list?.sources.find((s) => s.model === pick);
  useEffect(() => {
    setResolved(undefined);
    if (!source) return;
    setName(source.name);
    setFourBit(source.fourBit);
    if (source.providerId && list?.targets.some((t) => t.id === source.providerId)) setTarget(source.providerId);
    if (!source.ok) return;
    setResolved('busy');
    let gone = false;
    api<Resolved>(`/api/heretic/resolve?model=${encodeURIComponent(source.model)}${source.params ? `&params=${Math.round(source.params)}` : ''}`, { quiet: true }).then(
      (r) => {
        if (gone) return;
        setResolved(r);
        setFourBit(r.fourBit);
      },
      (e: Error) => !gone && setResolved({ name: source.name, ok: false, fourBit: false, needGb: 0, why: e.message }),
    );
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick]);

  if (!info) return <div className="card text-sm text-slate-400">Uncensoring models is for admins.</div>;
  const ok = resolved && resolved !== 'busy' && resolved.ok && resolved.repo ? resolved : undefined;
  const nameOk = NAME.test(name.trim());
  const running = info.jobs.filter((j) => ACTIVE.includes(j.state));
  const finished = info.jobs.filter((j) => j.state === 'done');
  const failed = info.jobs.filter((j) => !ACTIVE.includes(j.state) && j.state !== 'done');

  const start = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok || !source) return;
    setBusy(true);
    try {
      await api('/api/heretic', { body: { model: ok.repo, source: source.model, via: ok.via, name: name.trim(), providerId: target || list?.targets[0]?.id, trials, fourBit: fourBit && ok.fourBitFits !== false, hours } });
      toast('Uncensoring started: it waits for a free GPU and for chats to end.', 'ok');
      setPick('');
      void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="card space-y-3">
        <div>
          <h3 className="font-semibold">Uncensor a model</h3>
          <p className="text-xs text-slate-400">
            Removes a model's refusals with{' '}
            <a className="underline" href="https://github.com/p-e-w/heretic" target="_blank" rel="noreferrer">
              Heretic
            </a>
            , converts it to GGUF and adds it to Ollama under a new name. For an Ollama model the matching Hugging Face (safetensors) model is downloaded. The whole model must fit in GPU memory + RAM
            together{list && ` (this server: ${list.hardware.vramGb} GB GPU + ${list.hardware.ramGb} GB RAM)`}. It waits for a free GPU and never starts while a chat runs; a 4B model takes about 30–60
            minutes.
          </p>
        </div>
        {!info.available.ok && <div className="text-sm text-amber-300">{info.available.why}</div>}
        {info.available.ok && (
          <form className="space-y-2" onSubmit={start}>
            <Select className="input w-full" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="Model to uncensor">
              <option value="">{list ? 'Pick a model on this server…' : 'Loading models…'}</option>
              {list?.sources.map((s) => (
                <option key={s.model} value={s.model} disabled={!s.ok}>
                  {s.label}
                  {s.params ? ` · ${billions(s.params)}` : ''}
                  {!s.ok ? ` — not possible: ${s.why}` : s.fourBit ? ' — 4-bit only' : ''}
                </option>
              ))}
            </Select>
            {source && (
              <div className="rounded-md bg-[#161b22] p-2 text-sm">
                {resolved === 'busy' && <span className="text-slate-400">Looking for its Hugging Face model…</span>}
                {resolved && resolved !== 'busy' && resolved.repo && (
                  <div>
                    Heretic uses{' '}
                    <a className="font-mono text-indigo-300 underline" href={`https://huggingface.co/${resolved.repo}`} target="_blank" rel="noreferrer">
                      {resolved.repo}
                    </a>
                    {resolved.via && <span className="text-xs text-slate-500"> ({resolved.via})</span>}
                    {resolved.params ? (
                      <span className="text-xs text-slate-400">
                        {' '}
                        · {billions(resolved.params)} parameters, needs about {resolved.needGb} GB
                      </span>
                    ) : null}
                  </div>
                )}
                {resolved && resolved !== 'busy' && resolved.why && <div className={resolved.ok ? 'text-amber-300' : 'text-red-300'}>{resolved.ok ? resolved.why : `Not possible: ${resolved.why}`}</div>}
                {!source.ok && <div className="text-red-300">Not possible: {source.why}</div>}
              </div>
            )}
            {ok && (
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-slate-400">
                  New model name
                  <input className={`input mt-0.5 w-full font-mono ${nameOk ? '' : 'border-red-500'}`} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} />
                </label>
                <label className="text-xs text-slate-400">
                  Into
                  <Select className="input mt-0.5 w-full" value={target || list?.targets[0]?.id || ''} onChange={(e) => setTarget(e.target.value)}>
                    {list?.targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </Select>
                </label>
                <div className="flex items-center gap-3 text-sm sm:col-span-2">
                  <label className="flex items-center gap-1">
                    Trials <input className="input w-20" type="number" min={10} max={500} value={trials} onChange={(e) => setTrials(Number(e.target.value) || 100)} />
                  </label>
                  <label
                    className={`flex items-center gap-1 ${ok.fourBitFits === false ? 'text-slate-500' : ''}`}
                    title={ok.fourBitFits === false ? 'Not possible for this model: in 4-bit it must fit on the GPUs alone, and it does not' : 'Load the model in 4 bits: a quarter of the memory, for big models'}
                  >
                    <input type="checkbox" disabled={ok.fourBitFits === false} checked={fourBit && ok.fourBitFits !== false} onChange={(e) => setFourBit(e.target.checked)} /> 4-bit
                    {ok.fourBitFits === false && <span className="text-xs text-amber-300">(too big for the GPU)</span>}
                  </label>
                  <HoursPicker value={hours} onChange={setHours} />
                  <button className="btn ml-auto" disabled={busy || !nameOk || !list?.targets.length}>
                    Uncensor as {name.trim() || '…'}
                  </button>
                </div>
              </div>
            )}
          </form>
        )}
      </div>

      {running.length > 0 && (
        <div className="card space-y-3">
          <h3 className="font-semibold">Running</h3>
          {running.map((j) => (
            <div key={j.id} className="space-y-1 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono">{j.name}</span>
                <span className="text-xs text-slate-500">from {j.source ? `${j.source} → ${j.model}` : j.model}</span>
                <a className="ml-auto text-xs text-indigo-300 hover:underline" href={`/api/heretic/${j.id}/log`} target="_blank" rel="noreferrer">
                  Log
                </a>
                {['waiting', 'running', 'paused'].includes(j.state) && (
                  <button
                    className="text-xs text-amber-300 hover:underline"
                    title={j.heldByUser ? 'Go on now (from its checkpoint)' : 'Stop for now and give the GPU back; it keeps its trials'}
                    onClick={() => void api(`/api/heretic/${j.id}/${j.heldByUser ? 'resume' : 'pause'}`, { method: 'POST' }).then(load)}
                  >
                    {j.heldByUser ? '▶ Resume' : '⏸ Pause'}
                  </button>
                )}
                <button className="text-xs text-red-300 hover:underline" onClick={() => void api(`/api/heretic/${j.id}`, { method: 'DELETE' }).then(load)}>
                  Cancel
                </button>
              </div>
              <div className="h-2 overflow-hidden rounded bg-[#21262d]" role="progressbar" aria-valuenow={j.progress.pct} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full bg-indigo-500 transition-all" style={{ width: `${Math.max(2, j.progress.pct)}%` }} />
              </div>
              <div className="flex flex-wrap gap-x-3 text-xs text-slate-400">
                <span>{j.progress.pct}%</span>
                {j.progress.step && <span>Step {j.progress.step}</span>}
                <span className={j.state === 'paused' ? 'text-amber-300' : ''}>
                  {j.state === 'paused' ? '⏸ ' : ''}
                  {j.note}
                </span>
                {j.progress.elapsedSec !== undefined && <span>running {duration(j.progress.elapsedSec)}</span>}
                {j.progress.etaSec !== undefined && <span>about {duration(j.progress.etaSec)} left</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                <span>Pauses by itself for chats, workflows, ComfyUI and other GPU jobs.</span>
                <HoursPicker
                  value={j.hours}
                  onChange={(h) => void api(`/api/heretic/${j.id}/hours`, { method: 'PUT', body: { hours: h ?? null } }).then(load, (e: Error) => toast(e.message))}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {finished.length > 0 && (
        <div className="card space-y-2">
          <h3 className="font-semibold">Uncensored models</h3>
          {finished.map((j) => (
            <div key={j.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono text-emerald-300">{j.name}</span>
              <span className="text-xs text-slate-500">
                from {j.source ?? j.model}
                {j.progress.elapsedSec ? ` · took ${duration(j.progress.elapsedSec)}` : ''}
              </span>
              <a className="ml-auto text-xs text-slate-400 hover:underline" href={`/api/heretic/${j.id}/log`} target="_blank" rel="noreferrer">
                Log
              </a>
              <button className="btn px-2 py-0.5 text-xs" onClick={() => void openInChat(j.providerId, j.name).catch((e: Error) => toast(e.message))}>
                Use in chat
              </button>
            </div>
          ))}
        </div>
      )}

      {failed.length > 0 && (
        <div className="card space-y-1">
          <h3 className="font-semibold">Stopped</h3>
          {failed.map((j) => (
            <div key={j.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-mono">{j.name}</span>
              <span className={j.state === 'error' ? 'text-red-300' : 'text-slate-400'}>{j.note}</span>
              <a className="ml-auto text-xs text-slate-400 hover:underline" href={`/api/heretic/${j.id}/log`} target="_blank" rel="noreferrer">
                Log
              </a>
              <button
                className="btn px-2 py-0.5 text-xs"
                disabled={running.length > 0}
                title={running.length ? 'Another uncensor job is running — one at a time' : 'Run it again with the same settings (from its checkpoint when it got that far)'}
                onClick={() =>
                  void api(`/api/heretic/${j.id}/retry`, { method: 'POST' }).then(() => {
                    toast('Trying again: it waits for a free GPU and for chats to end.', 'ok');
                    void load();
                  })
                }
              >
                ↻ Retry
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
