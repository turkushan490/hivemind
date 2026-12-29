// R301 F: "Best for hard 3D building: … because …", with the same pick and the same words as the chat.
import { useState } from 'react';
import type { bestWork } from './calc';
import { niceName } from './calc';
import { LEVEL_NAME, LEVELS, type Difficulty } from './types';

export function BestWork({ bestAt, onOpen, start = 'hard' }: { bestAt: (level: Difficulty) => ReturnType<typeof bestWork>; onOpen: (model: string) => void; start?: Difficulty }) {
  const [level, setLevel] = useState<Difficulty>(start);
  return (
    <section className="mb-3 min-w-0 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium text-slate-100">What the chat picks</h3>
        <span className="flex gap-1" role="group" aria-label="How hard the task is">
          {LEVELS.map((l) => (
            <button key={l} type="button" aria-pressed={l === level} onClick={() => setLevel(l)} className={`rounded px-2 py-1 text-xs ${l === level ? 'bg-indigo-500/20 text-indigo-200' : 'text-slate-400 hover:text-slate-200'}`}>
              {LEVEL_NAME[l]}
            </button>
          ))}
        </span>
      </div>
      <ul className="mt-1 space-y-1.5">
        {bestAt(level).map(({ work, label, pick }) => (
          <li key={work} className="min-w-0 break-words text-slate-300">
            <span className="text-slate-400">
              Best for {level} {label}:{' '}
            </span>
            {pick ? (
              <>
                <button type="button" className="break-all text-left font-medium text-slate-100 hover:text-indigo-300" title={pick.id} onClick={() => onOpen(pick.id)}>
                  {niceName(pick.id)}
                </button>{' '}
                <span className="text-xs text-slate-400">
                  because: {pick.why.slice(pick.why.indexOf(': ') + 2)}
                  {pick.note && <span className="text-amber-300"> ({pick.note})</span>}
                  {pick.offer && <span className="block">{pick.offer.why}</span>}
                </span>
              </>
            ) : (
              <span className="italic text-slate-500">not tested yet</span>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-xs text-slate-500">Scores within 5 points or one job are equally good; then the faster one wins. In Auto the chat takes these when they are installed and fit; a model you chose by hand stays.</p>
    </section>
  );
}
