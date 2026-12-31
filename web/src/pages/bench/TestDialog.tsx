// "Test models": which models, quick or full, on which GPU. The rare choices (kinds of test, one level) sit under "More choices".
import { useMemo, useState } from 'react';
import { Dialog } from '../../components/Dialog';
import { Select } from '../../components/Select';
import { BENCHES, LEVELS, LEVEL_NAME, type Bench, type Difficulty, type RunBody } from './types';

export function TestDialog(p: {
  models: { model: string; name: string }[];
  gpus: { value: string; label: string }[];
  /** Open with only these models ticked ("Test again"). */
  only?: string[];
  /** Open with this GPU ticked ("Test again" on the card it ran on). */
  gpu?: string;
  busy: boolean;
  /** The saved test times ("Only between …"). */
  times?: { from: string; to: string };
  onRun: (body: RunBody) => void;
  onClose: () => void;
}) {
  const [timed, setTimed] = useState(true);
  const [from, setFrom] = useState(p.times?.from ?? '05:00');
  const [to, setTo] = useState(p.times?.to ?? '09:00');
  const [all, setAll] = useState(!p.only?.length);
  const [picked, setPicked] = useState<string[]>(p.only ?? []);
  const [q, setQ] = useState('');
  const [quick, setQuick] = useState(false);
  const [big, setBig] = useState(false);
  const [gpus, setGpus] = useState<string[]>(p.gpu ? [p.gpu] : []);
  const [kinds, setKinds] = useState<Bench[]>(BENCHES.map((b) => b.key));
  const [level, setLevel] = useState<'' | Difficulty>('');
  const list = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return p.models.filter((m) => words.every((w) => m.model.toLowerCase().includes(w)));
  }, [p.models, q]);

  const start = () => {
    const body: RunBody = { quick, benchmarks: kinds };
    if (big && !quick) {
      body.big = true;
      if (!kinds.includes('long')) body.benchmarks = [...kinds, 'long'];
    }
    if (level) body.difficulty = level;
    else if (quick) body.difficulty = 'normal';
    else body.difficulties = [...LEVELS];
    if (!all) body.models = picked;
    if (gpus.length) body.gpus = gpus;
    if (timed) {
      body.timed = true;
      if (from !== p.times?.from || to !== p.times?.to) body.times = { from, to };
    }
    p.onRun(body);
  };
  const timesBad = timed && (!from || !to || from === to);
  const radio = 'flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2';
  const on = (x: boolean) => (x ? 'border-indigo-500 bg-indigo-500/10' : 'border-[#30363d]');

  return (
    <Dialog title="Test models" onClose={p.onClose} wide>
      <section>
        <h4 className="mb-1 text-sm font-medium text-slate-200">Which models</h4>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={`${radio} ${on(all)}`}>
            <input type="radio" checked={all} onChange={() => setAll(true)} className="mt-1" />
            <span>All local models</span>
          </label>
          <label className={`${radio} ${on(!all)}`}>
            <input type="radio" checked={!all} onChange={() => setAll(false)} className="mt-1" />
            <span>Only the ones I pick {!all && picked.length > 0 && <span className="text-slate-400">({picked.length})</span>}</span>
          </label>
        </div>
        {!all && (
          <div className="mt-2 rounded-md border border-[#30363d] p-2">
            <input className="input mb-2 py-1" placeholder="Search a model" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search a model" />
            <div className="max-h-48 space-y-0.5 overflow-y-auto text-sm">
              {list.map((m) => (
                <label key={m.model} className="flex items-center gap-2 break-all" title={m.model}>
                  <input type="checkbox" checked={picked.includes(m.model)} onChange={(e) => setPicked((x) => (e.target.checked ? [...x, m.model] : x.filter((v) => v !== m.model)))} />
                  {m.name}
                </label>
              ))}
              {!list.length && <p className="text-slate-500">No model found. Models that were never tested are only in "All local models".</p>}
            </div>
          </div>
        )}
      </section>

      <section>
        <h4 className="mb-1 text-sm font-medium text-slate-200">How thorough</h4>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={`${radio} ${on(quick)}`}>
            <input type="radio" checked={quick} onChange={() => setQuick(true)} className="mt-1" />
            <span>
              Quick
              <span className="block text-xs text-slate-400">About 2 minutes a model. Good for a first look; the result is marked as not sure.</span>
            </span>
          </label>
          <label className={`${radio} ${on(!quick)}`}>
            <input type="radio" checked={!quick} onChange={() => setQuick(false)} className="mt-1" />
            <span>
              Full
              <span className="block text-xs text-slate-400">Easy, normal and hard questions. Takes much longer, but this is the result that counts.</span>
            </span>
          </label>
        </div>
        {!quick && (
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={big} onChange={(e) => setBig(e.target.checked)} />
            <span>
              Big memory (slow)
              <span className="block text-xs text-slate-400">Also texts of 128K, 200K, 256K, 400K, 512K and 1M tokens, as far as the model and this computer can hold. Can take an hour or more a model.</span>
            </span>
          </label>
        )}
      </section>

      <section>
        <h4 className="mb-1 text-sm font-medium text-slate-200">When</h4>
        <div className="grid gap-2 sm:grid-cols-2">
          <label className={`${radio} ${on(timed)}`}>
            <input type="radio" checked={timed} onChange={() => setTimed(true)} className="mt-1" />
            <span className="min-w-0">
              <span className="flex flex-wrap items-center gap-1">
                Only between
                <input type="time" className="input w-[6.5rem] py-0.5" value={from} onChange={(e) => (setFrom(e.target.value), setTimed(true))} aria-label="From" />
                and
                <input type="time" className="input w-[6.5rem] py-0.5" value={to} onChange={(e) => (setTo(e.target.value), setTimed(true))} aria-label="To" />
              </span>
              <span className="block text-xs text-slate-400">Pauses at the end time and goes on by itself the next time. Outside these times it waits.</span>
            </span>
          </label>
          <label className={`${radio} ${on(!timed)}`}>
            <input type="radio" checked={!timed} onChange={() => setTimed(false)} className="mt-1" />
            <span>
              Start now
              <span className="block text-xs text-slate-400">Runs until it is done, whatever the time.</span>
            </span>
          </label>
        </div>
        {timesBad && <p className="mt-1 text-xs text-amber-300">The start and end time must not be the same.</p>}
      </section>

      {p.gpus.length > 0 && (
        <section>
          <h4 className="mb-1 text-sm font-medium text-slate-200">On which graphics card</h4>
          <div className="flex flex-wrap gap-2 text-sm">
            {[{ value: 'auto', label: 'Let HiveMind choose' }, ...p.gpus].map((g) => (
              <label key={g.value} className={`flex items-center gap-1.5 rounded-md border px-2 py-1 ${on(gpus.includes(g.value))}`}>
                <input type="checkbox" checked={gpus.includes(g.value)} onChange={(e) => setGpus((x) => (e.target.checked ? [...x, g.value] : x.filter((v) => v !== g.value)))} />
                {g.label}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-slate-400">Nothing ticked: all cards work through one list, the fastest that holds a model tests it, the others measure its speed. Tick cards to use only those. One card ticked: everything is tested there.</p>
        </section>
      )}

      <details className="rounded-md border border-[#30363d] px-3 py-2 text-sm">
        <summary className="cursor-pointer text-slate-300">More choices</summary>
        <div className="mt-2 space-y-3">
          <label className="flex flex-wrap items-center gap-2">
            Only one level
            <Select className="input w-auto py-0.5" value={level} onChange={(e) => setLevel(e.target.value as '' | Difficulty)}>
              <option value="">No, as chosen above</option>
              {LEVELS.map((d) => (
                <option key={d} value={d}>
                  {LEVEL_NAME[d]}
                </option>
              ))}
            </Select>
          </label>
          <div>
            <div className="mb-1">Kinds of test</div>
            <div className="grid gap-1 sm:grid-cols-2">
              {BENCHES.map((b) => (
                <label key={b.key} className="flex items-start gap-1.5" title={b.hint}>
                  <input type="checkbox" className="mt-1" checked={kinds.includes(b.key)} onChange={(e) => setKinds((x) => (e.target.checked ? [...x, b.key] : x.filter((v) => v !== b.key)))} />
                  <span>
                    {b.label}
                    <span className="block text-[11px] text-slate-500">{b.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-2 pb-1">
        <button className="btn" onClick={start} disabled={p.busy || timesBad || !kinds.length || (!all && !picked.length)}>
          {p.busy ? 'Starting…' : 'Start test'}
        </button>
        <span className="text-xs text-slate-400">It runs in the background and waits while a chat answers or a picture is made. You can leave this page.</span>
      </div>
    </Dialog>
  );
}
