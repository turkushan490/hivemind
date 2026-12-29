// Settings → Voice → Who is talking (R174): switch voice ID on, teach it a voice, set how strict it is, test it live,
// and see the last checks. It only tells HiveBot who talks; it is not a lock.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { DownloadActions } from '../components/DownloadActions';
import { toast } from '../notify';
import { micErrorProblem, micSupport, pickRecordType, recordingType, VOICE_MESSAGE } from '../voiceCore';
import { toWav16k } from '../voice';

export interface Speaker {
  decision: 'owner' | 'known' | 'self' | 'other' | 'unknown';
  name?: string;
  score?: number;
  threshold?: number;
  speechSeconds?: number;
  reason?: string;
}
export interface Status {
  enabled: boolean;
  threshold: number;
  learn: boolean;
  available: boolean;
  model: { state: 'missing' | 'downloading' | 'checking' | 'ready' | 'error'; got?: number; total?: number; error?: string; partBytes?: number };
  worker: { running: boolean; starting: boolean; lastError?: string };
  windows: { robot?: string; device: string; until: number }[];
  self: { voice: string; made: boolean; error?: string }[];
}
export interface Person {
  name: string;
  role: 'owner' | 'known';
  devices: { device: string; samples: number; learned: number; speechSeconds: number; createdAt: string }[];
}
interface Pending {
  name: string;
  device: string;
  samples: number;
  speechSeconds: number;
  needed: { samples: number; speechSeconds: number };
}
export type Check = Speaker & { at: string; device: string; ms?: number };

/** Read aloud one by one; after the last one it starts again until there is enough speech. */
export const SENTENCES = [
  "What's the weather going to be like this afternoon?",
  'Turn on the lights in the living room, please.',
  'Set a timer for ten minutes and remind me to stretch.',
  'Tell me a short story about a robot and a dragon.',
  'Search the web for the best pizza in the neighbourhood.',
  'Remind me tomorrow morning to call my sister back.',
  'Play some quiet music in the kitchen while I am cooking.',
];

/** What a check found, in plain words. */
export function saidBy(s: Speaker): string {
  if (s.decision === 'owner') return 'You';
  if (s.decision === 'known') return s.name ?? 'Someone I know';
  if (s.decision === 'self') return `HiveBot's own voice${s.name ? ` (${s.name})` : ''}`;
  if (s.decision === 'other') return 'Someone else';
  return 'Not sure';
}

/** One device of a person: when it was taught, and how much it learned by itself since. */
export function deviceText(d: Person['devices'][number]): string {
  if (!d.samples) return d.learned < 5 ? `${d.device} (getting to know it: ${d.learned} of 5)` : `${d.device} (learned by itself, ${d.learned} sentences)`;
  return `${d.device} (taught ${new Date(d.createdAt).toLocaleDateString()}${d.learned ? `, ${d.learned} sentences learned since` : ''})`;
}

/** What teaching a voice needs (the server's SAMPLES_NEEDED / SPEECH_NEEDED). */
export const NEEDED = { samples: 5, speechSeconds: 10 };

/** How far teaching is, 0–100: both enough sentences and enough seconds of speech are needed. */
export function teachProgress(samples: number, seconds: number, needed = NEEDED): number {
  return Math.round(Math.min(1, samples / needed.samples, seconds / needed.speechSeconds) * 100);
}

/** One person's card: taught or not, when they were last heard and the score of that check. */
export function personSummary(p: Person, checks: Check[]): { taught: boolean; lastHeard?: string; lastScore?: number } {
  const taught = p.devices.some((d) => d.samples > 0 || d.learned >= 5);
  const mine = checks.find((c) => (p.name === 'owner' ? c.decision === 'owner' : c.decision === 'known' && c.name === p.name));
  return { taught, ...(mine && { lastHeard: mine.at }), ...(mine?.score !== undefined && { lastScore: mine.score }) };
}

/** The state of voice ID in one line, and whether that is a problem. */
export function stateText(s: Status): { text: string; bad?: boolean } {
  if (!s.available) return { text: 'This HiveMind can not run it: it needs the Docker version.', bad: true };
  if (!s.enabled) return { text: 'Off. HiveBot listens to everyone.' };
  const m = s.model;
  if (m.state === 'downloading') return { text: `Getting the voice model: ${m.total ? Math.round(((m.got ?? 0) / m.total) * 100) : 0}% of ${Math.round((m.total ?? 0) / 1e6)} MB…` };
  if (m.state === 'error') return { text: m.error ?? 'The voice model could not be downloaded.', bad: true };
  if (m.state !== 'ready') return { text: 'Checking the voice model…' };
  if (s.worker.running) return { text: 'On and ready.' };
  return s.worker.starting || !s.worker.lastError ? { text: 'Starting…' } : { text: `It stopped and starts again by itself: ${s.worker.lastError}`, bad: true };
}

/** One recording at a time: start, then stop gives a 16 kHz WAV (or the original when the browser can't convert it). */
function useRecorder() {
  const [recording, setRecording] = useState(false);
  const rec = useRef<{ stop: () => Promise<Blob | null>; drop: () => void } | null>(null);
  useEffect(() => () => rec.current?.drop(), []);
  const start = async (): Promise<boolean> => {
    const can = micSupport();
    if (!can.ok) return toast(VOICE_MESSAGE[can.problem], 'info'), false;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      return toast(VOICE_MESSAGE[micErrorProblem(err)], 'info'), false;
    }
    const type = pickRecordType(MediaRecorder);
    const r = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    const parts: Blob[] = [];
    r.ondataavailable = (e) => e.data.size && parts.push(e.data);
    const ended = new Promise<Blob>((done) => (r.onstop = () => done(new Blob(parts, { type: recordingType(parts, r.mimeType, type) }))));
    const off = () => stream.getTracks().forEach((t) => t.stop());
    rec.current = {
      stop: async () => {
        if (r.state === 'recording') r.stop();
        const blob = await ended;
        off();
        return blob.size ? ((await toWav16k(blob)) ?? blob) : null;
      },
      drop: off,
    };
    r.start(250);
    setRecording(true);
    return true;
  };
  const stop = async () => {
    const r = rec.current;
    rec.current = null;
    setRecording(false);
    return r ? r.stop() : null;
  };
  return { recording, start, stop };
}

async function sendAudio<T>(path: string, audio: Blob): Promise<T | undefined> {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': audio.type || 'audio/webm' }, body: audio }).catch(() => null);
  const data = await res?.json().catch(() => ({}));
  if (!res?.ok) {
    toast((data as { error?: string })?.error ?? VOICE_MESSAGE.offline);
    return undefined;
  }
  return data as T;
}

/** Teaching a voice in the browser: one sentence at a time. */
function Learn({ name, onDone }: { name: string; onDone: (finished: boolean) => void }) {
  const rec = useRecorder();
  const [n, setN] = useState(0);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<{ usable: boolean; reason?: string }>();
  const [got, setGot] = useState({ samples: 0, seconds: 0, ready: false });
  const base = `/api/voice/speakers/${name}`;
  const press = async () => {
    if (!rec.recording) {
      setLast(undefined);
      return void (await rec.start());
    }
    setBusy(true);
    try {
      const audio = await rec.stop();
      const r = audio && (await sendAudio<{ usable: boolean; reason?: string; samples: number; totalSpeechSeconds: number; ready: boolean }>(`${base}/samples?device=browser`, audio));
      if (!r) return;
      setLast(r);
      setGot({ samples: r.samples, seconds: r.totalSpeechSeconds, ready: r.ready });
      if (r.usable) setN((x) => x + 1);
    } finally {
      setBusy(false);
    }
  };
  const end = async (what: 'finish' | 'cancel') => {
    setBusy(true);
    try {
      await api(`${base}/${what}?device=browser`, { method: 'POST', body: {} });
      if (what === 'finish') toast('Voice learned. The recordings are deleted.', 'info');
      onDone(what === 'finish');
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 rounded-md border border-indigo-500/50 bg-[#161b22] p-3">
      <div className="text-xs text-slate-400">
        Teaching {name === 'owner' ? 'your voice' : name}: press Record, read the sentence aloud in a normal voice somewhere quiet, then press Stop. Sentence {n + 1}.
      </div>
      <p className="text-base text-slate-100">“{SENTENCES[n % SENTENCES.length]}”</p>
      <div className="space-y-0.5">
        <div className="h-1.5 overflow-hidden rounded bg-[#21262d]" role="progressbar" aria-valuenow={teachProgress(got.samples, got.seconds)} aria-valuemin={0} aria-valuemax={100}>
          <div className="h-full bg-indigo-400" style={{ width: `${teachProgress(got.samples, got.seconds)}%` }} />
        </div>
        <span className="text-xs text-slate-500">
          {got.samples} of {NEEDED.samples} sentences · {got.seconds} of {NEEDED.speechSeconds} s of speech{got.ready ? ' · enough: press Finish (more sentences make it surer)' : ''}
        </span>
      </div>
      {last && !last.usable && <p className="text-xs text-amber-300">Not used, say it again: {last.reason}</p>}
      <div className="flex flex-wrap gap-2">
        <button className="btn" disabled={busy} onClick={() => void press()}>
          {busy ? 'One moment…' : rec.recording ? '■ Stop' : '● Record'}
        </button>
        {got.ready && !rec.recording && (
          <button className="btn" disabled={busy} onClick={() => void end('finish')}>
            Finish
          </button>
        )}
        <button className="btn-ghost" disabled={busy} onClick={() => void end('cancel')}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Settings → Voice and Lab → Voices show this same component (`where` only changes the pointer to the other place). */
export function WhoIsTalking({ isAdmin, where = 'settings' }: { isAdmin: boolean; where?: 'settings' | 'lab' }) {
  const [adding, setAdding] = useState(false);
  const [justTaught, setJustTaught] = useState<string>();
  const [s, setS] = useState<Status>();
  const [people, setPeople] = useState<Person[]>([]);
  const [pending, setPending] = useState<Pending[]>([]);
  const [checks, setChecks] = useState<Check[]>([]);
  const [robots, setRobots] = useState<{ id: string; name: string }[]>([]);
  const [learning, setLearning] = useState<string>();
  const [newName, setNewName] = useState('');
  const [level, setLevel] = useState<number>();
  const [result, setResult] = useState<Speaker>();
  const [testing, setTesting] = useState(false);
  const rec = useRecorder();

  const load = useCallback(async () => {
    const q = { quiet: true };
    const [st, sp, h] = await Promise.all([
      api<Status>('/api/settings/voice-id', q).catch(() => undefined),
      api<{ speakers: Person[]; pending: Pending[] }>('/api/voice/speakers', q).catch(() => undefined),
      api<{ checks: Check[] }>('/api/voice/speakers/history', q).catch(() => undefined),
    ]);
    if (st) setS(st);
    if (sp) (setPeople(sp.speakers), setPending(sp.pending));
    if (h) setChecks(h.checks);
  }, []);
  useEffect(() => {
    void load();
    if (isAdmin) void api<{ robots: { id: string; name: string }[] }>('/api/robots', { quiet: true }).then((r) => setRobots(r.robots), () => {});
  }, [load, isAdmin]);
  // It changes by itself: the download, learning on the robot, new checks.
  const fast = !!s?.enabled && (s.model.state !== 'ready' || !s.worker.running || s.windows.length > 0);
  useEffect(() => {
    if (!s?.enabled) return;
    const t = setInterval(() => void load(), fast ? 2000 : 15_000);
    return () => clearInterval(t);
  }, [s?.enabled, fast, load]);

  if (!s) return null;
  const save = async (p: { enabled?: boolean; threshold?: number; learn?: boolean }) => {
    await api<Status>('/api/settings/voice-id', { method: 'PUT', body: p }).then(setS, () => {});
    setLevel(undefined);
  };
  const open = async (body: { robot?: string; device?: string }) => {
    try {
      await api('/api/voice/speakers/enrol/open', { method: 'POST', body });
      toast('Learning is open for 10 minutes. Now say "learn my voice" there.', 'info');
      await load();
    } catch {
      /* toast shown */
    }
  };
  const test = async () => {
    if (!rec.recording) {
      setResult(undefined);
      return void (await rec.start());
    }
    setTesting(true);
    try {
      const audio = await rec.stop();
      const r = audio && (await sendAudio<Speaker>('/api/voice/speakers/check?device=browser', audio));
      if (r) setResult(r);
      await load();
    } finally {
      setTesting(false);
    }
  };
  const forget = async (name: string) => {
    if (!confirm(`Forget the voice of ${name === 'owner' ? 'you' : name}? It must be learned again after this.`)) return;
    await api(`/api/voice/speakers/${name}`, { method: 'DELETE' }).catch(() => {});
    await load();
  };
  const state = stateText(s);
  const threshold = level ?? s.threshold;
  const named = newName.trim().toLowerCase();
  const nameOk = /^[a-z0-9_-]{1,40}$/.test(named);

  return (
    <section className="space-y-3 text-sm" aria-label="Who is talking">
      <h3 className="text-sm font-semibold">Who is talking</h3>
      <p className="text-xs text-slate-400">
        HiveBot hears whether it is you, someone you know, itself, or a stranger or the TV. It is not a lock: a recording of your voice can fool it, so it never replaces the PIN. Voices are stored encrypted and never leave this server.
        {where === 'settings' ? ' The same is in Lab → Voices.' : ' The same is in Settings → Voice.'}
      </p>
      {s.available && !s.enabled && (
        <p className="rounded-md bg-amber-500/10 p-2 text-xs text-amber-200" role="note">
          Recognising voices is switched off, so HiveBot treats everyone the same. {isAdmin ? 'Tick “Recognise voices” below to switch it on (the first time it downloads its voice model, and shows how far that is).' : 'An admin can switch it on.'}
        </p>
      )}
      <label className="flex items-center gap-2">
        <input type="checkbox" disabled={!isAdmin || !s.available} checked={s.enabled} onChange={(e) => void save({ enabled: e.target.checked })} />
        Recognise voices
      </label>
      <div className={`flex flex-wrap items-center gap-2 text-xs ${state.bad ? 'text-amber-300' : 'text-slate-400'}`} role="status">
        {state.text}{' '}
        {s.enabled && s.model.state === 'error' && isAdmin && (
          <DownloadActions
            what="the voice model"
            running={false}
            bytes={s.model.partBytes}
            onRetry={() => api('/api/settings/voice-id/model', { method: 'POST', body: {} }).then(load, () => {})}
            onDelete={() => api('/api/settings/voice-id/model', { method: 'DELETE' }).then(load, () => {})}
          />
        )}
      </div>

      {s.enabled && (
        <>
          <div className="space-y-1">
            {!people.length && <p className="text-slate-300">No voice learned yet. Until then HiveBot listens to everyone.</p>}
            {people.map((p) => {
              const sum = personSummary(p, checks);
              return (
                <div key={p.name} className="space-y-1 rounded-md border border-[#30363d] px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <b>{p.name === 'owner' ? 'You' : p.name}</b>
                    <span className={`rounded px-1.5 text-[11px] ${sum.taught ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-200'}`}>{sum.taught ? 'Taught' : 'Not taught yet'}</span>
                    <span className="text-xs text-slate-400">
                      {sum.lastHeard
                        ? `Last heard ${new Date(sum.lastHeard).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${sum.lastScore !== undefined ? `, score ${sum.lastScore.toFixed(2)}` : ''}`
                        : 'Not heard yet'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500">{p.devices.map(deviceText).join(', ')}</div>
                  {isAdmin && !learning && (
                    <div className="flex flex-wrap gap-1">
                      <button className="btn-ghost py-0.5 text-xs" onClick={() => (setJustTaught(undefined), setLearning(p.name))}>
                        Teach again
                      </button>
                      <button className="btn-ghost py-0.5 text-xs" disabled={testing} onClick={() => void test()}>
                        {rec.recording ? '■ Stop' : 'Test my voice'}
                      </button>
                      <button className="btn-ghost ml-auto py-0.5 text-xs text-rose-300" onClick={() => void forget(p.name)}>
                        Forget
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {pending
              .filter((p) => p.device !== 'browser')
              .map((p) => (
                <p key={`${p.name}${p.device}`} className="text-xs text-sky-300">
                  Learning {p.name === 'owner' ? 'your voice' : p.name} on {p.device}: {p.samples} of {p.needed.samples} sentences, {p.speechSeconds} s of speech.
                </p>
              ))}
          </div>

          {isAdmin && learning && (
            <Learn
              key={learning}
              name={learning}
              onDone={(finished) => {
                if (finished) setJustTaught(learning);
                setLearning(undefined);
                void load();
              }}
            />
          )}
          {isAdmin && justTaught && !learning && (
            <div className="space-y-1 rounded-md border border-emerald-500/40 bg-emerald-500/5 p-3">
              <p>
                Done: {justTaught === 'owner' ? 'your voice' : `${justTaught}'s voice`} is taught. Now test it: press the button, say a full sentence, then press Stop.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button className="btn" disabled={testing} onClick={() => void test()}>
                  {testing ? 'Listening back…' : rec.recording ? '■ Stop' : '● Test now'}
                </button>
                <button className="btn-ghost" onClick={() => setJustTaught(undefined)}>
                  Later
                </button>
              </div>
            </div>
          )}
          {isAdmin && adding && !learning && (
            <div className="space-y-2 rounded-md border border-indigo-500/50 bg-[#161b22] p-3">
              <p className="text-xs text-slate-400">Step 1 of 3: their name. Then they read a few sentences aloud (about a minute), then you test it.</p>
              <div className="flex flex-wrap items-center gap-2">
                <input className="input w-48 py-1" placeholder="Name, e.g. sam" aria-label="Name of the person" value={newName} onChange={(e) => setNewName(e.target.value)} />
                <button
                  className="btn"
                  disabled={!nameOk}
                  onClick={() => {
                    setLearning(named);
                    setNewName('');
                    setAdding(false);
                    setJustTaught(undefined);
                  }}
                >
                  Next: read sentences
                </button>
                <button className="btn-ghost" onClick={() => setAdding(false)}>
                  Cancel
                </button>
              </div>
              {newName && !nameOk && <p className="text-xs text-amber-300">Use letters, digits, - or _ (no spaces).</p>}
            </div>
          )}
          {isAdmin && !learning && !adding && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                <button className="btn" onClick={() => (setJustTaught(undefined), setLearning('owner'))}>
                  {people.some((p) => p.name === 'owner') ? 'Teach my voice again here' : 'Teach my voice here'}
                </button>
                <button className="btn-ghost" onClick={() => setAdding(true)}>
                  + Add a person
                </button>
                {robots.map((r) => (
                  <button key={r.id} className="btn-ghost" onClick={() => void open({ robot: r.id })}>
                    Learn on {r.name}
                  </button>
                ))}
                <button className="btn-ghost" onClick={() => void open({ device: 'pc' })}>
                  Learn on the PC app
                </button>
              </div>
              <p className="text-xs text-slate-400">Teach it once here. Each microphone sounds different, so teaching it on your other devices too makes it better sooner.</p>
              {s.windows.map((w) => (
                <p key={w.robot ?? 'pc'} className="text-xs text-sky-300">
                  Learning is open on {w.robot ? (robots.find((r) => r.id === w.robot)?.name ?? 'the robot') : 'the PC app'} until {new Date(w.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: say “learn my voice” there.
                </p>
              ))}
            </div>
          )}

          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" disabled={!isAdmin} checked={s.learn} onChange={(e) => void save({ learn: e.target.checked })} />
            <span>
              Keep learning while people talk
              <span className="block text-xs text-slate-400">It gets better from sentences it is sure about. It keeps no recordings, and always compares with what you taught it, so it can not slowly turn into someone else.</span>
            </span>
          </label>

          <label className="block space-y-1">
            <span>
              How strict: <b>{threshold.toFixed(2)}</b>
            </span>
            <input
              type="range"
              className="block w-full max-w-sm"
              min={0.1}
              max={0.8}
              step={0.01}
              value={threshold}
              disabled={!isAdmin}
              onChange={(e) => setLevel(Number(e.target.value))}
              onPointerUp={() => level !== undefined && void save({ threshold: level })}
              onKeyUp={() => level !== undefined && void save({ threshold: level })}
              onBlur={() => level !== undefined && void save({ threshold: level })}
            />
            <span className="block text-xs text-slate-400">Higher: strangers get through less, but it may not know you sometimes. Lower: the other way round.</span>
          </label>

          <div className="flex flex-wrap items-center gap-3">
            <button className="btn-ghost" disabled={testing || !!learning} onClick={() => void test()}>
              {testing ? 'Listening back…' : rec.recording ? '■ Stop' : '● Test'}
            </button>
            {rec.recording && <span className="text-xs text-slate-400">Say a full sentence, then press Stop.</span>}
            {result && (
              <span role="status">
                <b>{saidBy(result)}</b>
                {result.score !== undefined && ` · score ${result.score.toFixed(2)} (needs ${(result.threshold ?? s.threshold).toFixed(2)})`}
                {result.reason && <span className="text-xs text-slate-400"> · {result.reason}</span>}
              </span>
            )}
          </div>

          {checks.length > 0 && (
            <details>
              <summary className="cursor-pointer text-slate-300">Last {checks.length} checks</summary>
              <div className="mt-1 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-left text-slate-500">
                    <tr>
                      <th className="py-1 pr-3 font-normal">Time</th>
                      <th className="pr-3 font-normal">Device</th>
                      <th className="pr-3 font-normal">Who</th>
                      <th className="font-normal">Score</th>
                    </tr>
                  </thead>
                  <tbody>
                    {checks.map((c, i) => (
                      <tr key={i} title={c.reason} className="border-t border-[#21262d]">
                        <td className="py-1 pr-3 whitespace-nowrap">{new Date(c.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</td>
                        <td className="pr-3">{c.device}</td>
                        <td className="pr-3">{saidBy(c)}</td>
                        <td>{c.score?.toFixed(2) ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          {s.self.length > 0 && (
            <p className="text-xs text-slate-400">
              HiveBot knows {s.self.filter((x) => x.made).length} of its {s.self.length} own voices, so it does not answer itself. The rest is learned when the server is quiet.
            </p>
          )}
        </>
      )}
      <p className="text-[11px] text-slate-500">
        Voice model: WeSpeaker ResNet34-LM (
        <a className="underline" href="https://huggingface.co/Wespeaker/wespeaker-voxceleb-resnet34-LM" target="_blank" rel="noreferrer">
          WeSpeaker
        </a>
        , CC BY 4.0).
      </p>
    </section>
  );
}
