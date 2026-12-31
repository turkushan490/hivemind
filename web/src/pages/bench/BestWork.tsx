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
      <table className="mt-1 w-full table-fixed text-left text-xs">
        <thead className="text-slate-500">
          <tr>
            <th className="w-[24%] py-1 pr-1 font-normal">Work</th>
            <th className="py-1 pr-1 font-normal">Model</th>
            <th className="w-[13%] py-1 pr-1 font-normal">Score</th>
            <th className="w-[15%] py-1 pr-1 font-normal" title="Tokens per second">Tok/s</th>
            <th className="w-[13%] py-1 font-normal">Tools</th>
          </tr>
        </thead>
        {bestAt(level).map(({ work, label, pick, out }) => (
          <tbody key={work} className="border-t border-[#30363d] align-top text-slate-300">
            <tr>
              <th scope="row" className="break-words py-1 pr-1 font-normal text-slate-400">{label}</th>
              {pick ? (
                <>
                  <td className="py-1 pr-1">
                    <button type="button" className="break-all text-left font-medium text-slate-100 hover:text-indigo-300" title={pick.id} onClick={() => onOpen(pick.id)}>
                      {niceName(pick.id)}
                    </button>
                  </td>
                  <td className="py-1 pr-1">{pick.row.score === undefined ? '–' : `${pick.row.score}%`}</td>
                  <td className="py-1 pr-1">{pick.row.tps ? Math.round(pick.row.tps * (pick.row.tps < 10 ? 10 : 1)) / (pick.row.tps < 10 ? 10 : 1) : '–'}</td>
                  <td className="py-1">{pick.row.tools ? pick.row.tools.ok ? 'yes' : <span className="text-amber-300">no</span> : <span title="This work needs no tools">–</span>}</td>
                </>
              ) : (
                <td colSpan={4} className="py-1 italic text-slate-500">not tested yet</td>
              )}
            </tr>
            {(pick || out.length > 0) && (
              <tr>
                <td colSpan={5} className="break-words pb-1.5 text-slate-400">
                  {pick && pick.why.slice(pick.why.indexOf(': ') + 2)}
                  {pick?.note && <span className="text-amber-300"> ({pick.note})</span>}
                  {pick?.slower && <span className="block">{niceName(pick.slower.id)} has {pick.slower.score}% and is {Math.round(pick.slower.ms / pick.row.ms)}x slower</span>}
                  {pick?.tryFirst && <span className="block">Not sure: {niceName(pick.tryFirst.id)} ({pick.tryFirst.score}%) is {Math.round(pick.row.ms / pick.tryFirst.ms)}x faster and goes first where the result can be measured</span>}
                  {pick?.offer && <span className="block">{pick.offer.why}</span>}
                  {out.map((o) => (
                    <span key={o.id} className="block text-amber-300">{niceName(o.id)} is out: {o.why}</span>
                  ))}
                </td>
              </tr>
            )}
          </tbody>
        ))}
      </table>
      <p className="mt-1.5 text-xs text-slate-500">Scores within 5 points or one job are equally good; then the faster one wins. Work with tools needs 80% in the tools test. In Auto the chat takes these when they are installed and fit; a model you chose by hand stays.</p>
    </section>
  );
}
