// R306: what the nights ask and leave to a person: "X failed. Test again?", the models that are off for the night, and
// the tested models a newer test is there for. The questions are also on top of the Problems page.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { niceName } from './calc';
import type { Night } from './types';

export type NightAnswer = 'yes' | 'no' | 'never' | 'on' | 'off';
export const answerNight = (model: string, answer: NightAnswer) => api<Night>('/api/models/bench/night/model', { method: 'PUT', body: { model, answer } });

export function NightQuestions({ ask, canAnswer, onAnswer }: { ask: Night['ask']; canAnswer: boolean; onAnswer: (model: string, a: NightAnswer) => void }) {
  if (!ask.length) return null;
  return (
    <section aria-label="Questions of the night test" className="mb-3 space-y-2 rounded-md border border-amber-700/60 bg-amber-500/5 px-3 py-2 text-sm">
      {ask.map((q) => (
        <div key={q.model} className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 basis-60 break-words text-slate-200">
            🌙 <b className="break-all">{niceName(q.model)}</b>: {q.why}. Test again?
          </span>
          {canAnswer ? (
            <span className="flex flex-wrap gap-2">
              <button className="btn py-0.5" onClick={() => onAnswer(q.model, 'yes')} title="Once more, the next night">
                Yes
              </button>
              <button className="btn-ghost py-0.5" onClick={() => onAnswer(q.model, 'no')} title="Off for the night until you switch it on again">
                No
              </button>
              <button className="btn-ghost py-0.5" onClick={() => onAnswer(q.model, 'never')} title="Off for the night until you switch it on again">
                Never at night
              </button>
            </span>
          ) : (
            <span className="text-xs text-slate-400">An admin can answer.</span>
          )}
        </div>
      ))}
    </section>
  );
}

/** The questions on a page that does not know the night yet (Problems). */
export function NightQuestionsHere({ active, isAdmin }: { active: boolean; isAdmin: boolean }) {
  const [ask, setAsk] = useState<Night['ask']>([]);
  useEffect(() => {
    if (active) void api<Night>('/api/models/bench/night', { quiet: true }).then((n) => setAsk(n.ask)).catch(() => {});
  }, [active]);
  return <NightQuestions ask={ask} canAnswer={isAdmin} onAnswer={(m, a) => void answerNight(m, a).then((n) => setAsk(n.ask)).catch(() => {})} />;
}

const count = (n: number) => `${n} model${n === 1 ? '' : 's'}`;

export function NightPanel({ n, isAdmin, busy, onAnswer, onTest }: { n: Night; isAdmin: boolean; busy: boolean; onAnswer: (model: string, a: NightAnswer) => void; onTest: (models: string[]) => void }) {
  return (
    <>
      <NightQuestions ask={n.ask} canAnswer={isAdmin} onAnswer={onAnswer} />
      {n.off.length > 0 && (
        <details className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
          <summary className="cursor-pointer text-slate-300">🌙 {count(n.off.length)} off for the night</summary>
          {n.off.map((m) => (
            <label key={m} className="mt-2 flex items-center gap-2">
              <input type="checkbox" checked={false} disabled={!isAdmin} onChange={() => onAnswer(m, 'on')} />
              <span className="min-w-0 break-all">Test {niceName(m)} at night again</span>
            </label>
          ))}
        </details>
      )}
      {n.newer.length > 0 && (
        <details className="mb-3 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
          <summary className="cursor-pointer text-slate-300">Newer test available for {count(n.newer.length)} (the night leaves them alone)</summary>
          {n.newer.length > 1 && (
            <button className="btn mt-2 py-0.5" disabled={busy} onClick={() => onTest(n.newer.map((x) => x.model))}>
              Test all {n.newer.length} again…
            </button>
          )}
          {n.newer.map((x) => (
            <div key={x.model} className="mt-2 flex items-center gap-2">
              <span className="min-w-0 flex-1 break-words">
                <span className="break-all">{niceName(x.model)}</span> <span className="text-xs text-slate-400">{x.why}</span>
              </span>
              <button className="btn-ghost shrink-0 py-0.5 text-xs" disabled={busy} onClick={() => onTest([x.model])}>
                Test again…
              </button>
            </div>
          ))}
        </details>
      )}
    </>
  );
}
