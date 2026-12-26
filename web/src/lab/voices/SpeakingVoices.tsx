// Lab → Voices → "Voices that can speak" (R183): make a copy of a voice without a workflow, and look after the voices.
import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { toast } from '../../notify';
import { micErrorProblem, micSupport, pickRecordType, recordingType, VOICE_MESSAGE } from '../../voiceCore';
import { cleanVoiceName, jobHeadline, levelHint, levelOf, MEDIA, READ_SENTENCES, stepLine, whyNotStart, type MakeJob } from './makeFlow';
import { Loading } from '../../components/Motion';

export interface ClonedVoice {
  id: string;
  name: string;
  engine: string;
  created: string;
  minutes: number;
  versions: number;
  usedFor: string[];
  recordings: number;
}
export interface LabInfo {
  canManage: boolean;
  engine: { available: boolean; enabled: boolean };
  testSentence: string;
  voices: ClonedVoice[];
  jobs: MakeJob[];
}

const raw = (path: string) => `/api/files/raw?inline=1&path=${encodeURIComponent(path)}`;

/** Plays one sentence in a voice through /api/voice/speak. */
async function speakTest(voice: string, text: string, audio: { current: HTMLAudioElement | null }) {
  const res = await fetch('/api/voice/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice, format: 'mp3' }) });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || `Speaking failed (${res.status})`);
  const note = res.headers.get('x-voice-note');
  audio.current?.pause();
  audio.current = new Audio(URL.createObjectURL(await res.blob()));
  void audio.current.play();
  if (note) toast(decodeURIComponent(note), 'info');
}

export function SpeakingVoices({ piper }: { piper?: { enabled: boolean; onStarted: () => void } }) {
  const [info, setInfo] = useState<LabInfo>();
  const [flow, setFlow] = useState<{ name: string; better: boolean; files: string[] }>();
  const [playing, setPlaying] = useState<string>();
  const audio = useRef<HTMLAudioElement | null>(null);

  const load = () =>
    api<LabInfo>('/api/voice/lab', { quiet: true })
      .then(setInfo)
      .catch(() => {});
  useEffect(() => {
    void load();
  }, []);
  const job = info?.jobs[0];
  const busy = job?.state === 'running';
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => void load(), 2000);
    return () => clearInterval(t);
  }, [busy]);
  useEffect(() => {
    return () => audio.current?.pause();
  }, []);

  if (!info) return <Loading className="text-sm text-slate-400" />;

  const play = async (voice: string) => {
    setPlaying(voice);
    try {
      await speakTest(voice, info.testSentence, audio);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setPlaying(undefined);
    }
  };
  const cancel = async () => {
    if (!job || !confirm('Stop making this voice?')) return;
    await api(`/api/voice/lab/jobs/${job.id}/cancel`, { method: 'POST' }).catch(() => {});
    void load();
  };

  return (
    <section className="card space-y-3">
      <div className="space-y-1">
        <h3 className="font-semibold">Copied voices</h3>
        <p className="text-xs text-slate-400">
          <b className="text-slate-300">Copy</b>: ready in minutes from a few recordings; uses the graphics card a little each time it speaks.{' '}
          <b className="text-slate-300">Fast voice (Piper)</b>: trained for hours at night, then speaks without the graphics card (below).
        </p>
      </div>
      {!info.engine.available && <p className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-200">This install has no voice engine (it needs the HiveMind Docker image), so copies can&apos;t be made or speak here.</p>}
      {info.engine.available && !info.engine.enabled && <p className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-200">The voice engine is switched off. Switch it on in Settings → Voice → Voice engine to make and hear copied voices.</p>}

      {job && (busy || (job.finishedAt && Date.now() - new Date(job.finishedAt).getTime() < 6 * 3600_000)) && (
        <JobView
          job={job}
          voice={info.voices.find((v) => v.name === job.voice)}
          onCancel={cancel}
          onRetry={() => setFlow({ name: job.voice, better: job.better, files: job.files })}
          onChanged={load}
        />
      )}

      {info.voices.length === 0 ? (
        <p className="text-sm text-slate-400">No copied voices yet.{info.canManage ? ' Press “Make a new voice” to start.' : ''}</p>
      ) : (
        <ul className="space-y-2">
          {info.voices.map((v) => (
            <VoiceCard
              key={v.id}
              v={v}
              canManage={info.canManage}
              busy={busy}
              playing={playing === v.id}
              onPlay={() => void play(v.id)}
              onBetter={() => setFlow({ name: v.name, better: true, files: [] })}
              piper={piper}
              onChanged={load}
            />
          ))}
        </ul>
      )}

      {info.canManage &&
        (flow ? (
          <MakeFlow
            key={`${flow.name}-${flow.better}`}
            initial={flow}
            names={info.voices.map((v) => v.name)}
            busy={busy}
            onClose={() => setFlow(undefined)}
            onStarted={() => {
              setFlow(undefined);
              void load();
            }}
          />
        ) : (
          <button className="btn" disabled={busy} onClick={() => setFlow({ name: '', better: false, files: [] })}>
            + Make a new voice
          </button>
        ))}
    </section>
  );
}

function JobView({ job, voice, onCancel, onRetry, onChanged }: { job: MakeJob; voice?: ClonedVoice; onCancel: () => void; onRetry: () => void; onChanged: () => void }) {
  return (
    <div className={`space-y-2 rounded-md border p-3 text-sm ${job.state === 'error' ? 'border-rose-500/40' : job.state === 'done' ? 'border-emerald-500/40' : 'border-indigo-500/50'}`} role="status">
      <div className="flex flex-wrap items-center gap-2">
        <b>{jobHeadline(job)}</b>
        {job.state === 'running' && (
          <button className="btn-ghost ml-auto text-xs text-rose-300" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      <ul className="space-y-0.5 text-xs">
        {job.steps.map((s) => (
          <li key={s.id} className={s.state === 'error' ? 'text-rose-300' : s.state === 'done' ? 'text-emerald-300' : s.state === 'doing' ? 'text-slate-100' : 'text-slate-500'}>
            {stepLine(s)}
          </li>
        ))}
      </ul>
      {job.state === 'running' && <p className="text-xs text-slate-500">You can leave this page: it goes on on the server.</p>}
      {job.error && <p className="break-words text-xs text-rose-300">{job.error}</p>}
      {job.warning && <p className="text-xs text-amber-200">{job.warning}</p>}
      {job.test && (
        <div className="space-y-1">
          <span className="text-xs text-slate-400">Listen to the test sentence:</span>
          <audio controls preload="none" className="h-8 w-full" src={raw(job.test)} />
        </div>
      )}
      {job.state === 'done' && voice && <UseVoice v={voice} onChanged={onChanged} primary />}
      {(job.state === 'error' || job.state === 'cancelled') && (
        <button className="btn-ghost text-xs" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}

/** "Use this voice": for the chat (the default voice) or for a HiveBot character / app name. */
function UseVoice({ v, onChanged, primary }: { v: ClonedVoice; onChanged: () => void; primary?: boolean }) {
  const [who, setWho] = useState('');
  const use = async (body: { for: 'default' } | { for: 'character'; character: string }) => {
    try {
      await api(`/api/voice/lab/voices/${v.name}/use`, { body });
      toast(body.for === 'default' ? `${v.name} is now the default voice` : `${body.character} now speaks with ${v.name}`, 'ok');
      setWho('');
      onChanged();
    } catch {}
  };
  return (
    <div className="flex flex-wrap items-center gap-1">
      <span className="text-xs text-slate-400">Use this voice:</span>
      <button className={primary ? 'btn px-3 py-1 text-xs' : 'btn-ghost text-xs'} onClick={() => void use({ for: 'default' })}>
        For the chat (default)
      </button>
      <input className="input w-36 py-1 text-xs" placeholder="character, e.g. jarvis" aria-label="Character or app name" value={who} onChange={(e) => setWho(e.target.value)} />
      <button className="btn-ghost text-xs" disabled={!cleanVoiceName(who)} onClick={() => void use({ for: 'character', character: cleanVoiceName(who) })}>
        For this character
      </button>
    </div>
  );
}

function VoiceCard(p: {
  v: ClonedVoice;
  canManage: boolean;
  busy: boolean;
  playing: boolean;
  onPlay: () => void;
  onBetter: () => void;
  piper?: { enabled: boolean; onStarted: () => void };
  onChanged: () => void;
}) {
  const { v, canManage } = p;
  const [open, setOpen] = useState(false);
  const rename = async () => {
    const to = cleanVoiceName(prompt(`New name for ${v.name}`, v.name) ?? '');
    if (!to || to === v.name) return;
    try {
      await api(`/api/voice/lab/voices/${v.name}/rename`, { body: { to } });
      p.onChanged();
    } catch {}
  };
  const remove = async () => {
    const where = v.usedFor.length ? `\n\nIt is used as ${v.usedFor.join(', ')}; those fall back to the built-in voice.` : '';
    if (!confirm(`Delete the voice ${v.name}? This can't be undone.${where}`)) return;
    await api(`/api/voice/lab/voices/${v.name}`, { method: 'DELETE' }).catch(() => {});
    p.onChanged();
  };
  const previous = async () => {
    if (!confirm(`Put back the previous version of ${v.name}?`)) return;
    try {
      await api(`/api/voice/voices/${v.name}/previous`, { method: 'POST' });
      toast('The previous version is back', 'ok');
      p.onChanged();
    } catch {}
  };
  const fast = async () => {
    if (!confirm(`Train a fast Piper voice from the recordings of ${v.name}? It runs for hours at the lowest priority (it stops for chats and pictures).`)) return;
    try {
      await api(`/api/voice/lab/voices/${v.name}/piper`, { body: {} });
      toast(`Training piper:${v.name} started. Follow it under “Train a Piper voice”.`, 'ok');
      p.piper?.onStarted();
    } catch {}
  };
  return (
    <li className="space-y-2 rounded-md border border-[#30363d] p-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">{v.id}</span>
        <span className="text-xs text-slate-400">{[`${v.minutes} min of speech`, 'Copy (Qwen3-TTS)', v.created && new Date(v.created).toLocaleDateString()].filter(Boolean).join(' · ')}</span>
        <span className="ml-auto flex gap-1">
          <button className="btn-ghost text-xs" disabled={p.playing} onClick={p.onPlay}>
            {p.playing ? 'Speaking…' : '▶ Play a test'}
          </button>
          {canManage && (
            <button className="btn-ghost text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? 'Less' : 'More'}
            </button>
          )}
        </span>
      </div>
      <p className="text-xs text-slate-500">{v.usedFor.length ? `Used as ${v.usedFor.join(', ')}` : 'Not used anywhere yet'}</p>
      {canManage && open && (
        <div className="space-y-2">
          <UseVoice v={v} onChanged={p.onChanged} />
          <div className="flex flex-wrap gap-1">
            <button className="btn-ghost text-xs" disabled={p.busy} onClick={p.onBetter} title="Add more recordings and make it again">
              Make it better
            </button>
            {v.versions > 0 && (
              <button className="btn-ghost text-xs" onClick={() => void previous()}>
                Put back previous version
              </button>
            )}
            <button className="btn-ghost text-xs" disabled={v.usedFor.length > 0} title={v.usedFor.length ? 'Pick another voice where it is used first' : undefined} onClick={() => void rename()}>
              Rename
            </button>
            {p.piper?.enabled && v.recordings > 0 && (
              <button className="btn-ghost text-xs" onClick={() => void fast()}>
                Make a fast voice (Piper) from it
              </button>
            )}
            <button className="btn-ghost ml-auto text-xs text-rose-300" onClick={() => void remove()}>
              Delete
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/** The microphone with a level meter; each stop gives one recording. */
function useLevelRecorder() {
  const [recording, setRecording] = useState(false);
  const [level, setLevel] = useState(0);
  const cur = useRef<{ stop: () => Promise<Blob | null>; drop: () => void } | null>(null);
  useEffect(() => {
    return () => cur.current?.drop();
  }, []);
  const start = async (): Promise<boolean> => {
    const can = micSupport();
    if (!can.ok) {
      toast(VOICE_MESSAGE[can.problem], 'info');
      return false;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      toast(VOICE_MESSAGE[micErrorProblem(err)], 'info');
      return false;
    }
    const type = pickRecordType(MediaRecorder);
    const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const parts: Blob[] = [];
    r.ondataavailable = (e) => {
      if (e.data.size) parts.push(e.data);
    };
    const ended = new Promise<Blob>((done) => {
      r.onstop = () => done(new Blob(parts, { type: recordingType(parts, r.mimeType, type) }));
    });
    // The level meter: an analyser on the same stream.
    let ctx: AudioContext | undefined;
    let frame = 0;
    try {
      ctx = new AudioContext();
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const tick = () => {
        an.getByteTimeDomainData(buf);
        setLevel(levelOf(buf));
        frame = requestAnimationFrame(tick);
      };
      tick();
    } catch {
      /* no meter in this browser; recording still works */
    }
    const off = () => {
      cancelAnimationFrame(frame);
      void ctx?.close().catch(() => {});
      stream.getTracks().forEach((t) => t.stop());
      setLevel(0);
    };
    cur.current = {
      stop: async () => {
        if (r.state === 'recording') r.stop();
        const blob = await ended;
        off();
        return blob.size ? blob : null;
      },
      drop: off,
    };
    r.start(250);
    setRecording(true);
    return true;
  };
  const stop = async () => {
    const c = cur.current;
    cur.current = null;
    setRecording(false);
    return c ? c.stop() : null;
  };
  return { recording, level, start, stop };
}

function MakeFlow({ initial, names, busy, onClose, onStarted }: { initial: { name: string; better: boolean; files: string[] }; names: string[]; busy: boolean; onClose: () => void; onStarted: () => void }) {
  const [name, setName] = useState(initial.name);
  const [files, setFiles] = useState<string[]>(initial.files);
  const [consent, setConsent] = useState(false);
  const [how, setHow] = useState<'record' | 'upload' | 'files'>('record');
  const [sentence, setSentence] = useState(0);
  const [working, setWorking] = useState(false);
  const [library, setLibrary] = useState<string[]>();
  const rec = useLevelRecorder();
  const voice = cleanVoiceName(name);
  const why = whyNotStart({ name, files, consent }, { busy, names, better: initial.better });
  const add = (paths: string[]) => setFiles((f) => [...new Set([...f, ...paths])].slice(0, 50));

  useEffect(() => {
    if (how !== 'files' || library) return;
    api<{ path: string }[]>('/api/files', { quiet: true })
      .then((l) => setLibrary(l.map((f) => f.path).filter((p) => MEDIA.test(p))))
      .catch(() => setLibrary([]));
  }, [how, library]);

  const press = async () => {
    if (!rec.recording) {
      if (!voice) return toast('Give the voice a name first', 'info');
      await rec.start();
      return;
    }
    setWorking(true);
    try {
      const blob = await rec.stop();
      if (!blob) return;
      const res = await fetch(`/api/voice/lab/recordings?name=${encodeURIComponent(voice)}`, { method: 'POST', headers: { 'content-type': blob.type || 'audio/webm' }, body: blob });
      const data = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
      if (!res.ok || !data.path) throw new Error(data.error ?? `Saving the recording failed (${res.status})`);
      add([data.path]);
      setSentence((n) => n + 1);
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setWorking(false);
    }
  };
  const upload = async (list: FileList | null) => {
    if (!list?.length) return;
    setWorking(true);
    try {
      for (const f of Array.from(list)) {
        const safe = f.name.replace(/[^\w.-]+/g, '_');
        if (!MEDIA.test(safe)) {
          toast(`${f.name} is not an audio or video file`, 'error');
          continue;
        }
        const res = await fetch(`/api/files?name=${encodeURIComponent(`uploads/${safe}`)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
        const data = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
        if (!res.ok || !data.path) throw new Error(data.error ?? `Upload failed (${res.status})`);
        add([data.path]);
      }
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setWorking(false);
    }
  };
  const start = async () => {
    setWorking(true);
    try {
      await api('/api/voice/lab/make', { body: { name: voice, files, consent, better: initial.better } });
      toast(initial.better ? `Making ${voice} better` : `Making ${voice}`, 'ok');
      onStarted();
    } catch {
      /* toast shown */
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="space-y-3 rounded-md border border-indigo-500/50 bg-[#161b22] p-3 text-sm">
      <div className="flex items-center gap-2">
        <b>{initial.better ? `Make ${initial.name} better` : 'Make a new voice'}</b>
        <button className="btn-ghost ml-auto text-xs" onClick={onClose} disabled={rec.recording}>
          Close
        </button>
      </div>
      <p className="text-xs text-slate-400">
        {initial.better ? 'Add more recordings of the same voice; the voice is made again from all of them. The version before stays for 7 days.' : 'Three steps: a name, some recordings of the voice, and your OK. The server does the rest (a few minutes).'}
      </p>

      {!initial.better && (
        <label className="block space-y-1">
          <span className="text-xs text-slate-400">1. Name</span>
          <input className="input" placeholder="e.g. my-voice" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          {name && voice !== name.trim().toLowerCase() && <span className="text-xs text-slate-500">Saved as “{voice || '…'}”</span>}
        </label>
      )}

      <div className="space-y-2">
        <span className="text-xs text-slate-400">{initial.better ? '1.' : '2.'} Recordings: at least a minute of clear speech; 3–10 minutes is better. Only this voice, no music.</span>
        <div className="flex gap-1 rounded-lg bg-[#0d1117] p-0.5 text-xs" role="tablist">
          {(['record', 'upload', 'files'] as const).map((h) => (
            <button key={h} role="tab" aria-selected={how === h} className={`flex-1 rounded-md px-2 py-1 ${how === h ? 'bg-indigo-500/25 text-indigo-100' : 'text-slate-400'}`} onClick={() => setHow(h)}>
              {h === 'record' ? 'Record here' : h === 'upload' ? 'Upload files' : 'From Files'}
            </button>
          ))}
        </div>
        {how === 'record' && (
          <div className="space-y-2">
            <p className="text-xs text-slate-400">Press Record, read the sentence in your normal voice, press Stop. Repeat for a few sentences.</p>
            <p className="text-base text-slate-100">“{READ_SENTENCES[sentence % READ_SENTENCES.length]}”</p>
            {rec.recording && (
              <div className="space-y-0.5">
                <div className="h-2 overflow-hidden rounded bg-[#21262d]" aria-label="Microphone level">
                  <div className={`h-full ${rec.level > 0.9 ? 'bg-rose-400' : rec.level < 0.04 ? 'bg-slate-500' : 'bg-emerald-400'}`} style={{ width: `${Math.round(rec.level * 100)}%` }} />
                </div>
                <span className="text-xs text-slate-500">{levelHint(rec.level)}</span>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button className="btn" disabled={working} onClick={() => void press()}>
                {working ? 'Saving…' : rec.recording ? '■ Stop' : '● Record'}
              </button>
              {!rec.recording && (
                <button className="btn-ghost text-xs" onClick={() => setSentence((n) => n + 1)}>
                  Other sentence
                </button>
              )}
            </div>
          </div>
        )}
        {how === 'upload' && (
          <label className="block space-y-1">
            <span className="text-xs text-slate-400">Audio or video from this device (mp3, wav, m4a, flac, ogg, mp4, mkv, webm, mov). They go to Files → uploads.</span>
            <input type="file" multiple accept="audio/*,video/*" disabled={working} onChange={(e) => void upload(e.target.files)} className="block w-full text-xs" />
          </label>
        )}
        {how === 'files' && (
          <div className="max-h-48 space-y-0.5 overflow-y-auto rounded border border-[#30363d] p-1">
            {!library ? (
              <Loading className="text-xs text-slate-400" />
            ) : library.length === 0 ? (
              <p className="text-xs text-slate-400">No audio or video in Files yet.</p>
            ) : (
              library.map((f) => (
                <label key={f} className="flex items-center gap-2 text-xs">
                  <input type="checkbox" checked={files.includes(f)} onChange={(e) => (e.target.checked ? add([f]) : setFiles((x) => x.filter((y) => y !== f)))} />
                  <span className="break-all font-mono">{f}</span>
                </label>
              ))
            )}
          </div>
        )}
        {files.length > 0 && (
          <ul className="space-y-0.5 text-xs">
            {files.map((f) => (
              <li key={f} className="flex items-center gap-2">
                <span className="break-all font-mono text-slate-300">{f}</span>
                <button className="btn-ghost ml-auto px-1 py-0 text-xs" aria-label={`Remove ${f}`} onClick={() => setFiles((x) => x.filter((y) => y !== f))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
        <span>
          {initial.better ? '2.' : '3.'} This is my own voice, or I have permission from this person.
          <span className="block text-xs text-slate-400">Copying someone&apos;s voice without their OK is not allowed.</span>
        </span>
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" disabled={!!why || working || rec.recording} onClick={() => void start()}>
          {initial.better ? 'Make it better' : 'Make the voice'}
        </button>
        {why && <span className="text-xs text-slate-400">{why}</span>}
      </div>
    </div>
  );
}
