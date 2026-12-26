import type { ProviderInfo } from '@hivemind/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Select } from '../components/Select';
import { toast } from '../notify';
import { WhoIsTalking } from '../pages/WhoIsTalking';
import { useStored } from '../stored';
import { SpeakingVoices } from './voices/SpeakingVoices';
import { Loading } from '../components/Motion';

/**
 * Lab → Voices (R178): Piper voices that speak on the CPU (piper:<name>), and their training. Training is behind the
 * "Piper training (not tested yet)" switch until it has been run on the server.
 */

interface PiperVoice {
  id: string;
  name: string;
  created: string;
  minutes?: number;
  quality?: string;
  language?: string;
  settings: { lengthScale?: number; noiseScale?: number; noiseW?: number };
}
interface PiperJob {
  id: string;
  voice: string;
  state: 'preparing' | 'waiting' | 'training' | 'yielded' | 'paused' | 'exporting' | 'testing' | 'done' | 'error' | 'cancelled';
  device: 'gpu' | 'cpu';
  note?: string;
  warning?: string;
  error?: string;
  minutes?: number;
  clips?: number;
  step?: number;
  totalSteps?: number;
  epoch?: number;
  loss?: number;
  etaS?: number;
  sample?: string;
  tests?: string[];
  startedAt: string;
}
interface PiperInfo {
  available: boolean;
  canManage: boolean;
  voices: PiperVoice[];
  training: { enabled: boolean; installed: boolean; bases: { id: string; name: string; note?: string }[]; minMinutes: number; goodMinutes: number };
  jobs: PiperJob[];
}

const STATE: Record<PiperJob['state'], string> = {
  preparing: 'Making clips and writing down what is said',
  waiting: 'Waiting until the GPU is free',
  training: 'Training',
  yielded: 'Gave the GPU to a chat or picture; goes on later',
  paused: 'Paused',
  exporting: 'Making the voice file',
  testing: 'Saying the test sentences',
  done: 'Ready',
  error: 'Failed',
  cancelled: 'Cancelled',
};
const RUNNING = new Set<PiperJob['state']>(['preparing', 'waiting', 'training', 'yielded', 'exporting', 'testing']);

const raw = (path: string) => `/api/files/raw?inline=1&path=${encodeURIComponent(path)}`;
const eta = (s?: number) => (s == null ? '' : s < 90 ? `${Math.round(s)} s left` : s < 5400 ? `${Math.round(s / 60)} min left` : `${(s / 3600).toFixed(1)} h left`);

export function VoicesPanel({ providers }: { providers: ProviderInfo[] }) {
  const [info, setInfo] = useState<PiperInfo>();
  const [stored, setPart] = useStored<VoicePart>('lab.voices.part', 'recognise');
  const part: VoicePart = stored in PARTS ? stored : 'recognise';
  const [testText, setTestText] = useState('Good evening. Everything is ready when you are.');
  const [playing, setPlaying] = useState<string>();
  const audio = useRef<HTMLAudioElement | null>(null);

  const load = () =>
    api<PiperInfo>('/api/voice/piper', { quiet: true })
      .then(setInfo)
      .catch(() => {});
  useEffect(() => {
    load();
  }, []);
  // While a job runs, look again every few seconds.
  const busy = !!info?.jobs.some((j) => RUNNING.has(j.state));
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [busy]);
  useEffect(() => () => audio.current?.pause(), []);

  const play = async (voice: string) => {
    setPlaying(voice);
    try {
      const res = await fetch('/api/voice/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: testText, voice, format: 'mp3' }) });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || `Speaking failed (${res.status})`);
      const note = res.headers.get('x-voice-note');
      audio.current?.pause();
      audio.current = new Audio(URL.createObjectURL(await res.blob()));
      void audio.current.play();
      if (note) toast(decodeURIComponent(note), 'info');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setPlaying(undefined);
    }
  };

  if (!info) return <Loading className="text-sm text-slate-400" />;
  const speakingParts = <PiperParts info={info} providers={providers} testText={testText} setTestText={setTestText} playing={playing} play={(v) => void play(v)} load={load} />;
  return (
    <div className="space-y-4">
      <nav className="flex gap-1 rounded-lg bg-[#161b22] p-0.5" role="tablist" aria-label="Voices">
        {(Object.keys(PARTS) as VoicePart[]).map((p) => (
          <button key={p} role="tab" aria-selected={part === p} onClick={() => setPart(p)} className={`flex-1 rounded-md px-3 py-1.5 text-sm ${part === p ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400 hover:text-white'}`}>
            {PARTS[p].title}
          </button>
        ))}
      </nav>
      <p className="text-xs text-slate-400">{PARTS[part].what}</p>
      {part === 'recognise' ? (
        <section className="card">
          <WhoIsTalking isAdmin={info.canManage} where="lab" />
        </section>
      ) : (
        <>
          <SpeakingVoices piper={{ enabled: info.training.enabled, onStarted: load }} />
          {speakingParts}
        </>
      )}
    </div>
  );
}

/** The two parts of Lab → Voices (R183), each with one sentence saying what it is for. */
const PARTS = {
  recognise: { title: 'Recognise who is talking', what: 'Teach HiveBot the voices of you and the people around you, so it knows who is talking to it.' },
  speak: { title: 'Voices that can speak', what: 'Make voices HiveBot can read aloud with: a copy of your own voice, or of someone who said yes.' },
} as const;
type VoicePart = keyof typeof PARTS;

/** The Piper part (R178): fast voices on the CPU and their training. */
function PiperParts({ info, providers, testText, setTestText, playing, play, load }: { info: PiperInfo; providers: ProviderInfo[]; testText: string; setTestText: (t: string) => void; playing?: string; play: (v: string) => void; load: () => void }) {
  return (
    <>
      <section className="card space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-semibold">Fast voices (Piper)</h3>
          <span className="text-xs text-slate-400">Fast voices on the CPU, no GPU needed. Use them as piper:&lt;name&gt; in Speak, Voices for apps or the API.</span>
        </div>
        {!info.available && <p className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-200">Piper can&apos;t run here yet: the speech runtime (onnxruntime and espeak) is missing in this install.</p>}
        <label className="block space-y-1">
          <span className="text-xs text-slate-400">Test sentence</span>
          <input className="input" value={testText} maxLength={400} onChange={(e) => setTestText(e.target.value)} />
        </label>
        {info.voices.length === 0 ? (
          <p className="text-sm text-slate-400">No Piper voices yet. {info.canManage ? 'Add one from Files below, or train one.' : 'An admin can add them.'}</p>
        ) : (
          <ul className="space-y-2">
            {info.voices.map((v) => (
              <VoiceRow key={v.id} v={v} canManage={info.canManage} playing={playing === v.id} onPlay={() => play(v.id)} onChanged={load} />
            ))}
          </ul>
        )}
        {info.canManage && <ImportVoice onDone={load} />}
      </section>

      {info.canManage && <Training info={info} providers={providers} onChanged={load} />}
    </>
  );
}

function VoiceRow({ v, canManage, playing, onPlay, onChanged }: { v: PiperVoice; canManage: boolean; playing: boolean; onPlay: () => void; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [speed, setSpeed] = useState(v.settings.lengthScale ?? 1);
  const [variation, setVariation] = useState(v.settings.noiseScale ?? 0.667);
  const save = async () => {
    try {
      await api(`/api/voice/piper/${v.name}`, { method: 'PUT', body: { lengthScale: speed, noiseScale: variation } });
      toast('Saved', 'ok');
      onChanged();
    } catch {}
  };
  const remove = async () => {
    if (!confirm(`Delete the voice ${v.id}? Apps that use it fall back to the built-in voice.`)) return;
    await api(`/api/voice/piper/${v.name}`, { method: 'DELETE' }).catch(() => {});
    onChanged();
  };
  return (
    <li className="rounded-md border border-[#30363d] p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">{v.id}</span>
        <span className="text-xs text-slate-400">
          {[v.quality, v.language, v.minutes != null && `${v.minutes} min of speech`, v.created && new Date(v.created).toLocaleDateString()].filter(Boolean).join(' · ')}
        </span>
        <span className="ml-auto flex gap-1">
          <button className="btn-ghost text-xs" disabled={playing} onClick={onPlay}>
            {playing ? 'Speaking…' : '▶ Play'}
          </button>
          {canManage && (
            <button className="btn-ghost text-xs" onClick={() => setOpen(!open)}>
              Settings
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Pace: {speed.toFixed(2)} (higher is slower)</span>
            <input type="range" className="w-full" min={0.5} max={2} step={0.05} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Variation: {variation.toFixed(2)}</span>
            <input type="range" className="w-full" min={0} max={1.5} step={0.05} value={variation} onChange={(e) => setVariation(Number(e.target.value))} />
          </label>
          <div className="flex items-end gap-1">
            <button className="btn px-3 py-1.5 text-xs" onClick={save}>
              Save
            </button>
            <button className="btn-ghost text-xs text-rose-300" onClick={remove}>
              Delete
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

function ImportVoice({ onDone }: { onDone: () => void }) {
  const [onnx, setOnnx] = useState('');
  const [name, setName] = useState('');
  const go = async () => {
    try {
      const v = await api<{ id: string }>('/api/voice/piper/import', { body: { onnx: onnx.trim(), ...(name.trim() && { name: name.trim() }) } });
      toast(`Added ${v.id}`, 'ok');
      setOnnx('');
      setName('');
      onDone();
    } catch {}
  };
  return (
    <details className="text-sm">
      <summary className="cursor-pointer text-slate-300">Add a Piper voice from Files</summary>
      <div className="mt-2 space-y-2">
        <p className="text-xs text-slate-400">Upload the voice&apos;s .onnx and .onnx.json to Files first (same folder), then give the path of the .onnx here.</p>
        <div className="grid gap-2 sm:grid-cols-[2fr_1fr_auto]">
          <input className="input" placeholder="uploads/en_GB-alan-medium.onnx" value={onnx} onChange={(e) => setOnnx(e.target.value)} />
          <input className="input" placeholder="name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn" disabled={!onnx.trim()} onClick={go}>
            Add
          </button>
        </div>
      </div>
    </details>
  );
}

function Training({ info, providers, onChanged }: { info: PiperInfo; providers: ProviderInfo[]; onChanged: () => void }) {
  const t = info.training;
  const [voice, setVoice] = useState('');
  const [files, setFiles] = useState('');
  const [base, setBase] = useState(t.bases[0]?.id ?? '');
  const [providerId, setProviderId] = useState('');
  const [device, setDevice] = useState<'gpu' | 'cpu'>('gpu');
  const gpus = providers.filter((p) => p.local);

  const toggle = async (enabled: boolean) => {
    await api('/api/voice/piper-training', { method: 'PUT', body: { enabled } }).catch(() => {});
    onChanged();
  };
  const start = async () => {
    const list = files
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);
    try {
      await api('/api/voice/piper/train', { body: { voice: voice.trim(), files: list, base, device, ...(providerId && { providerId }) } });
      toast(`Training ${voice.trim()} started`, 'ok');
      setFiles('');
      onChanged();
    } catch {}
  };
  const act = async (id: string, action: 'pause' | 'resume' | 'cancel') => {
    if (action === 'cancel' && !confirm('Cancel this training? What it learned so far is kept and a new start goes on from there.')) return;
    await api(`/api/voice/piper/train/${id}/${action}`, { method: 'POST' }).catch(() => {});
    onChanged();
  };

  return (
    <section className="card space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Train a Piper voice</h3>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={t.enabled} onChange={(e) => toggle(e.target.checked)} />
          Piper training (not tested yet)
        </label>
      </div>
      <p className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-200">
        Only use recordings of a voice you have permission to copy: your own, or someone who agreed to it. Don&apos;t train voices of other people without their consent.
      </p>
      {!t.enabled ? (
        <p className="text-xs text-slate-400">
          Training has not been tested on a real server yet, so it is off. Switch it on to try it: it turns any audio or video into clean clips, writes down what is said, and fine-tunes a Piper voice from a ready-made one,
          at the lowest GPU priority (it stops for chats and pictures and goes on later).
        </p>
      ) : (
        <>
          {!t.installed && <p className="text-xs text-rose-300">The Piper trainer is not in this image (the Docker build skipped it). Training will fail until it is.</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-xs text-slate-400">Voice name</span>
              <input className="input" placeholder="jarvis" value={voice} maxLength={40} onChange={(e) => setVoice(e.target.value.toLowerCase())} />
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-slate-400">Start from</span>
              <Select className="input" value={base} onChange={(e) => setBase(e.target.value)}>
                {t.bases.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {b.note ? ` — ${b.note}` : ''}
                  </option>
                ))}
              </Select>
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-slate-400">GPU (trainer)</span>
              <Select className="input" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                <option value="">The default training GPU</option>
                {gpus.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </label>
            <label className="block space-y-1">
              <span className="text-xs text-slate-400">Runs on</span>
              <Select className="input" value={device} onChange={(e) => setDevice(e.target.value as 'gpu' | 'cpu')}>
                <option value="gpu">GPU (hours)</option>
                <option value="cpu">CPU only, in the training window (days)</option>
              </Select>
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Recordings in Files (one path per line: mp3, wav, m4a, flac, ogg, mp4, mkv, webm, mov)</span>
            <textarea className="input min-h-20 font-mono text-xs" placeholder={'uploads/jarvis/interview.mp4\nuploads/jarvis/reading.mp3'} value={files} onChange={(e) => setFiles(e.target.value)} />
            <span className="text-xs text-slate-500">
              At least {t.minMinutes} minutes of clear speech; {t.goodMinutes}+ minutes sounds much better. Music and other voices are cut out where possible.
            </span>
          </label>
          <button className="btn" disabled={!voice.trim()} onClick={start}>
            Start training
          </button>
        </>
      )}

      {info.jobs.length > 0 && (
        <ul className="space-y-2">
          {info.jobs.map((j) => {
            const pct = j.totalSteps ? Math.min(100, Math.round(((j.step ?? 0) / j.totalSteps) * 100)) : undefined;
            return (
              <li key={j.id} className="space-y-1 rounded-md border border-[#30363d] p-2 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono">piper:{j.voice}</span>
                  <span className={`text-xs ${j.state === 'error' ? 'text-rose-300' : j.state === 'done' ? 'text-emerald-300' : 'text-slate-400'}`}>
                    {STATE[j.state]}
                    {j.device === 'cpu' ? ' (CPU)' : ''}
                  </span>
                  <span className="ml-auto flex gap-1">
                    {RUNNING.has(j.state) && j.state !== 'exporting' && j.state !== 'testing' && (
                      <button className="btn-ghost text-xs" onClick={() => act(j.id, 'pause')}>
                        Pause
                      </button>
                    )}
                    {(j.state === 'paused' || j.state === 'error' || j.state === 'cancelled') && (
                      <button className="btn-ghost text-xs" onClick={() => act(j.id, 'resume')}>
                        Go on
                      </button>
                    )}
                    {RUNNING.has(j.state) || j.state === 'paused' ? (
                      <button className="btn-ghost text-xs text-rose-300" onClick={() => act(j.id, 'cancel')}>
                        Cancel
                      </button>
                    ) : null}
                  </span>
                </div>
                {pct !== undefined && j.state !== 'done' && (
                  <div className="h-1.5 overflow-hidden rounded bg-[#21262d]">
                    <div className="h-full bg-pink-400" style={{ width: `${pct}%` }} />
                  </div>
                )}
                <p className="text-xs text-slate-400">
                  {[
                    j.minutes != null && `${j.minutes} min in ${j.clips ?? '?'} clips`,
                    j.epoch != null && `epoch ${j.epoch}`,
                    j.loss != null && `loss ${j.loss.toFixed(3)}`,
                    pct !== undefined && j.state !== 'done' && `${pct}%`,
                    RUNNING.has(j.state) && eta(j.etaS),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {j.note && <p className="text-xs text-slate-300">{j.note}</p>}
                {j.warning && <p className="text-xs text-amber-200">{j.warning}</p>}
                {j.error && <p className="break-words text-xs text-rose-300">{j.error}</p>}
                {j.sample && !j.tests?.length && (
                  <div className="space-y-0.5">
                    <span className="text-xs text-slate-400">How it sounds so far:</span>
                    <audio controls preload="none" className="h-8 w-full" src={raw(j.sample)} />
                  </div>
                )}
                {!!j.tests?.length && (
                  <div className="space-y-1">
                    {j.tests.map((p) => (
                      <audio key={p} controls preload="none" className="h-8 w-full" src={raw(p)} />
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
