import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Loading } from '../components/Motion';

interface Sheet {
  model: string;
  sizeGB?: number;
  tps?: number | null;
  where: string;
  open: boolean;
  overall?: number;
  strengths: string[];
  weaknesses: string[];
  record?: { kinds: { kind: 'chat' | 'code'; good: number; bad: number; avoided: boolean }[]; failures: { why: string; text: string; n: number }[]; last: number };
}
const KIND = { chat: 'Chat', code: 'Coding' };
const nameOf = (id: string) => id.split('/').slice(1).join('/') || id;

/** R126: a datasheet per model: what it can do (Model test), how your answers went and why they failed. Auto reads it. */
export function ModelSheets({ active, startOpen }: { active: boolean; startOpen?: boolean }) {
  const [open, setOpen] = useState(!!startOpen);
  const [list, setList] = useState<Sheet[]>();
  const load = useCallback(() => {
    api<Sheet[]>('/api/models/sheets', { quiet: true })
      .then(setList)
      .catch(() => setList((l) => l ?? []));
  }, []);
  useEffect(() => {
    if (active && open) load();
  }, [active, open, load]);
  const forget = (model: string) => void api('/api/models/sheets/forget', { body: { model } }).then(load).catch(() => undefined);

  return (
    <div className="mb-3 rounded-md border border-[#30363d] bg-[#161b22]">
      <button className="flex w-full flex-wrap items-center gap-x-2 px-3 py-2 text-left text-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span>{open ? '▾' : '▸'}</span>
        <b>Model datasheets</b>
        <span className="text-xs text-slate-400">what each unrestricted model can do, and how your answers went — Auto uses this to choose</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-[#30363d] p-3">
          {!list && <Loading className="text-sm text-slate-400" />}
          {list?.length === 0 && <p className="text-sm text-slate-400">Nothing yet. Rate an answer in a chat (👍 / 👎) or run the Model test.</p>}
          <div className="grid gap-2 md:grid-cols-2">
            {list?.map((s) => (
              <div key={s.model} className="min-w-0 rounded-md border border-[#30363d] bg-[#0d1117] p-3 text-xs" data-testid="model-sheet">
                <div className="break-all text-sm text-slate-100">{nameOf(s.model)}</div>
                <div className="mt-0.5 text-slate-400">
                  {[
                    s.where === 'gone' ? 'not installed any more' : s.open ? '🔓 unrestricted' : 'has content limits',
                    s.sizeGB !== undefined && `${s.sizeGB} GB`,
                    s.tps ? `${s.tps} tok/s` : '',
                    s.overall !== undefined && `Model test ${s.overall}%`,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
                {s.record ? (
                  <div className="mt-2 space-y-1">
                    {s.record.kinds.map((k) => (
                      <div key={k.kind} className="flex flex-wrap items-center gap-2 text-slate-200">
                        <span className="w-14 text-slate-400">{KIND[k.kind]}</span>
                        <span>👍 {k.good}</span>
                        <span>👎 {k.bad}</span>
                        {k.avoided ? <span className="text-amber-300">Auto avoids it for this</span> : k.good > k.bad ? <span className="text-emerald-300">works well</span> : null}
                      </div>
                    ))}
                    {s.record.failures.length > 0 && <div className="text-slate-300">Failed on: {s.record.failures.map((f) => `${f.text} (${f.n}×)`).join(', ')}</div>}
                  </div>
                ) : (
                  <div className="mt-2 text-slate-500">Not rated yet</div>
                )}
                {s.strengths.length > 0 && <div className="mt-2 text-emerald-300/90">Good at: {s.strengths.join('; ')}</div>}
                {s.weaknesses.length > 0 && <div className="mt-1 text-amber-300/90">Weak at: {s.weaknesses.join('; ')}</div>}
                {s.record && (
                  <button className="mt-2 text-slate-500 hover:text-slate-200" title="Forget your ratings of this model: Auto gives it a fresh start" onClick={() => forget(s.model)}>
                    Forget ratings
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
