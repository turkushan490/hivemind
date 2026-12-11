import type { ChatModelSettings } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';

interface Part {
  id: string;
  name: string;
  does: string;
  downloaded: boolean;
  bytes: number;
}
interface Batch {
  at: string;
  pictures: number;
  refs: number;
  device: 'cuda' | 'cpu';
  loadS: number;
  perPictureS: number;
  unloadS: number;
  unloadOk: boolean;
  peakVramMb?: number;
  scores: { ref?: number; text?: number }[];
  error?: string;
}
interface Status {
  installed: boolean;
  models: Part[];
  recent: Batch[];
  current?: { phase: 'waiting' | 'checking'; pictures: number; since: string };
  settings?: NonNullable<ChatModelSettings['pictureCheck']>;
}
interface TestResult {
  results: { tags?: Record<string, number>; characters?: string[]; rating?: string; caption?: string; clipRefs?: number[]; clipText?: number }[];
  timing: { device: string; loadS: number; perPictureS: number[]; unloadS: number };
  verdicts: { score: number; ok?: boolean; doubt?: boolean; problems: string[] }[];
}

const gb = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const readAll = (files: FileList | null) =>
  Promise.all(
    [...(files ?? [])].map(
      (f) =>
        new Promise<string>((done, fail) => {
          const r = new FileReader();
          r.onload = () => done(String(r.result));
          r.onerror = () => fail(r.error);
          r.readAsDataURL(f);
        }),
    ),
  );

/**
 * The local Picture check (OpenCLIP bigG + WD14 tags + JoyCaption, inside HiveMind): status, the three models, the
 * last batches, a Test button, on/off and the score bands. Shown in Settings → Chat and on the Models page.
 */
export function PictureCheckCard({ active }: { active: boolean }) {
  const [st, setSt] = useState<Status>();
  const [pics, setPics] = useState<string[]>([]);
  const [refs, setRefs] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TestResult>();
  const [bands, setBands] = useState<{ pass: number; doubt: number }>();

  const load = () => api<Status>('/api/picture-check', { quiet: true }).then(setSt, () => {});
  useEffect(() => {
    if (!active) return;
    void load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [active]);
  useEffect(() => {
    if (st?.settings) setBands({ pass: st.settings.pass, doubt: st.settings.doubt });
  }, [st?.settings?.pass, st?.settings?.doubt]);

  if (!st) return <div className="text-sm text-slate-400">Picture check: loading…</div>;
  const pc = st.settings ?? { enabled: true, pass: 80, doubt: 60 };
  const save = async (patch: Partial<typeof pc>) => {
    try {
      await api('/api/chat/settings', { method: 'PUT', body: { pictureCheck: { ...pc, ...patch } } });
      toast('Picture check saved', 'ok');
      void load();
    } catch {}
  };
  const test = async () => {
    setBusy(true);
    setResult(undefined);
    try {
      setResult(await api<TestResult>('/api/picture-check', { method: 'POST', body: { images: pics, refImages: refs, ...(text.trim() && { text: text.trim() }) } }));
      void load();
    } catch {
    } finally {
      setBusy(false);
    }
  };
  const all = st.models.every((m) => m.downloaded);

  return (
    <div className="space-y-3 rounded border border-[#30363d] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm">
          <span className="font-medium">Picture check</span>{' '}
          <span className="text-xs text-slate-500">scores every picture the agent makes, inside HiveMind (no cloud, uncensored); in doubt → the vision model</span>
        </div>
        <label className="flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={pc.enabled} onChange={(e) => void save({ enabled: e.target.checked })} /> On
        </label>
      </div>
      <div className="flex flex-wrap gap-2 text-xs">
        <span className={`rounded px-2 py-0.5 ${st.installed ? 'bg-emerald-900/50 text-emerald-300' : 'bg-red-900/40 text-red-300'}`}>{st.installed ? 'Installed' : 'Not in this image (needs the HiveMind Docker image)'}</span>
        {st.installed && <span className="rounded bg-slate-800 px-2 py-0.5 text-slate-300">{all ? `Models downloaded (${gb(st.models.reduce((a, m) => a + m.bytes, 0))})` : 'Models download once, on the first check'}</span>}
        {st.current && (
          <span className="rounded bg-amber-900/40 px-2 py-0.5 text-amber-300">
            {st.current.phase === 'waiting' ? 'Waiting for the GPU' : 'Checking on the GPU'} — {st.current.pictures} picture{st.current.pictures > 1 ? 's' : ''}
          </span>
        )}
        {!st.current && st.recent[0] && <span className="rounded bg-slate-800 px-2 py-0.5 text-slate-300">Idle · last run on the {st.recent[0].device === 'cuda' ? 'GPU' : 'CPU'}</span>}
      </div>
      <ul className="space-y-1 text-xs">
        {st.models.map((m) => (
          <li key={m.id} className="flex flex-wrap gap-x-2">
            <span className="font-medium text-slate-200">{m.name}</span>
            <span className="text-slate-500">{m.downloaded ? gb(m.bytes) : 'not downloaded yet'}</span>
            <span className="text-slate-400">— {m.does}</span>
          </li>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2 sm:max-w-sm">
        <label className="block space-y-0.5 text-xs text-slate-400">
          Good from (score)
          <input
            type="number"
            className="input w-full text-sm"
            value={bands?.pass ?? pc.pass}
            onChange={(e) => setBands({ pass: Number(e.target.value), doubt: bands?.doubt ?? pc.doubt })}
            onBlur={() => bands && bands.pass !== pc.pass && void save({ pass: bands.pass })}
          />
        </label>
        <label className="block space-y-0.5 text-xs text-slate-400">
          Bad below (between: in doubt)
          <input
            type="number"
            className="input w-full text-sm"
            value={bands?.doubt ?? pc.doubt}
            onChange={(e) => setBands({ doubt: Number(e.target.value), pass: bands?.pass ?? pc.pass })}
            onBlur={() => bands && bands.doubt !== pc.doubt && void save({ doubt: bands.doubt })}
          />
        </label>
      </div>
      {st.recent.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="pr-2 font-normal">When</th>
                <th className="pr-2 font-normal">Pictures</th>
                <th className="pr-2 font-normal">Load</th>
                <th className="pr-2 font-normal">Per picture</th>
                <th className="pr-2 font-normal">Unload</th>
                <th className="font-normal">Scores (CLIP to ref / text)</th>
              </tr>
            </thead>
            <tbody className="text-slate-300">
              {st.recent.map((b) => (
                <tr key={b.at + b.pictures} className="border-t border-[#30363d]">
                  <td className="pr-2">{new Date(b.at).toLocaleTimeString()}</td>
                  <td className="pr-2">
                    {b.pictures}
                    {b.refs ? ` (+${b.refs} ref)` : ''} {b.device === 'cpu' ? 'CPU' : 'GPU'}
                  </td>
                  {b.error ? (
                    <td colSpan={4} className="text-red-300">
                      {b.error}
                    </td>
                  ) : (
                    <>
                      <td className="pr-2">{b.loadS}s</td>
                      <td className="pr-2">{b.perPictureS}s</td>
                      <td className="pr-2">{b.unloadOk ? `OK (${b.unloadS}s)` : `memory left (${b.unloadS}s)`}</td>
                      <td>{b.scores.map((s) => [s.ref, s.text].filter((x): x is number => x !== undefined).map((x) => x.toFixed(2)).join(' / ') || '–').join(', ')}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer text-slate-300">Test it</summary>
        <div className="mt-2 space-y-2">
          <label className="block space-y-0.5 text-slate-400">
            Pictures to check
            <input type="file" accept="image/*" multiple className="block text-xs" onChange={async (e) => setPics(await readAll(e.target.files))} />
          </label>
          <label className="block space-y-0.5 text-slate-400">
            Reference pictures (optional)
            <input type="file" accept="image/*" multiple className="block text-xs" onChange={async (e) => setRefs(await readAll(e.target.files))} />
          </label>
          <label className="block space-y-0.5 text-slate-400">
            What it must show (optional)
            <input className="input w-full text-sm" value={text} onChange={(e) => setText(e.target.value)} placeholder="e.g. one snorlax sleeping in a forest" />
          </label>
          <button className="btn text-xs" disabled={busy || !pics.length || !st.installed} onClick={() => void test()}>
            {busy ? 'Checking… (loads the models, then unloads them)' : `Check ${pics.length || ''} picture${pics.length === 1 ? '' : 's'}`}
          </button>
          {result && (
            <div className="space-y-2">
              <div className="text-slate-500">
                On the {result.timing.device === 'cuda' ? 'GPU' : 'CPU'}: load {result.timing.loadS}s, {result.timing.perPictureS.map((s) => `${s}s`).join(', ')} per picture, unload {result.timing.unloadS}s
              </div>
              {result.results.map((r, i) => {
                const v = result.verdicts[i];
                const tags = Object.entries(r.tags ?? {})
                  .sort((a, b) => b[1] - a[1])
                  .slice(0, 25);
                return (
                  <div key={i} className="flex gap-2 rounded border border-[#30363d] p-2">
                    {pics[i] && <img src={pics[i]} alt="" className="h-20 w-20 rounded object-cover" />}
                    <div className="min-w-0 space-y-1">
                      <div>
                        <span className={`font-medium ${v?.ok === true ? 'text-emerald-300' : v?.ok === false ? 'text-red-300' : 'text-amber-300'}`}>
                          Score {v?.score ?? '–'} — {v?.ok === true ? 'good' : v?.ok === false ? 'bad' : 'in doubt'}
                        </span>
                        {r.clipRefs?.length ? <span className="text-slate-500"> · CLIP to refs {r.clipRefs.map((x) => x.toFixed(2)).join(', ')}</span> : null}
                        {r.clipText !== undefined && <span className="text-slate-500"> · CLIP to text {r.clipText.toFixed(2)}</span>}
                        {r.rating && <span className="text-slate-500"> · {r.rating}</span>}
                      </div>
                      {v?.problems.length ? <div className="text-amber-300">{v.problems.join('; ')}</div> : null}
                      {r.caption && <div className="text-slate-300">{r.caption}</div>}
                      {tags.length > 0 && <div className="break-words text-slate-500">{tags.map(([t, s]) => `${t} ${s.toFixed(2)}`).join(', ')}</div>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}
