// R306: what the Model test does this second, asked every second: loading, reading, thinking, writing (with the last
// lines), building in Blender, checking. The bar moves per question. Pause, Skip this model and Stop are beside it.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { fmtDuration, gbText, niceName } from './calc';
import { BENCHES, type LiveLane, type LiveState } from './types';

/** No word from the model for this long = say so. */
export const QUIET_MS = 60_000;
const clock = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

/** What it does now, in one line. */
export function doingText(l: LiveLane): string {
  const secs = `${Math.floor(l.doingMs / 1000)} s`;
  const speed = l.tokens ? `: ${l.tokens} tokens so far${l.tps ? `, ${l.tps} tokens/s` : ''}` : '';
  switch (l.doing) {
    case 'loading':
      return `Loading the model${l.sizeBytes ? ` (${gbText(l.sizeBytes)})` : ''}${l.card ?? l.gpuName ? ` on ${l.card ?? l.gpuName}` : ''}, ${secs}; then it reads the question`;
    case 'reading':
      return `Reading the question, ${secs}`;
    case 'thinking':
      return `Thinking${speed}`;
    case 'writing':
      return `Writing ${l.question?.bench === 'code' || l.question?.bench === 'build3d' ? 'code' : 'the answer'}${speed}`;
    case 'building':
      return `Building in Blender, ${secs}`;
    case 'checking':
      return 'Checking the answer';
    default:
      return `Waiting${l.note ? `: ${l.note}` : ''}, ${secs}`;
  }
}
/** The whole test in percent, question by question. */
export function livePct(s: Pick<LiveState, 'done' | 'total' | 'lanes'>): number {
  if (!s.total) return 0;
  const part = s.lanes.reduce((n, l) => n + (l.question ? (l.question.nr - 1) / l.question.of : 0), 0);
  return Math.min(100, Math.round(((s.done + part) / s.total) * 1000) / 10);
}
const ICON: Record<LiveLane['doing'], string> = { waiting: '⏳', loading: '📦', reading: '📖', thinking: '💭', writing: '✍️', building: '🧊', checking: '🔎' };

function Bar({ pct, label, cls }: { pct: number; label: string; cls: string }) {
  return (
    <div className="h-1.5 overflow-hidden rounded bg-[#30363d]" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      <div className={`h-full transition-all ${cls}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function LiveView({ s, onPause, onStop, onSkip }: { s: LiveState; onPause: () => void; onStop: () => void; onSkip: (lane: number) => void }) {
  return (
    <section aria-label="What the test does now" className="mt-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-slate-400">
          {s.total ? `${s.done} of ${s.total} models done` : s.phase || 'Measuring speeds'}{s.etaMs ? `, about ${fmtDuration(s.etaMs)} left` : ''}
        </span>
        <span className="ml-auto flex gap-2">
          <button className="btn-ghost" onClick={onPause} disabled={s.pausing} title="Stops after the question that runs now; Continue goes on with the models left (also after an update)">
            {s.pausing ? 'Pausing…' : '⏸ Pause'}
          </button>
          <button className="btn-ghost" onClick={onStop} title="Stops for good (no Continue)">
            Stop
          </button>
        </span>
      </div>
      <div className="mt-2">
        <Bar pct={livePct(s)} label="The whole test" cls="bg-sky-500" />
      </div>
      {!s.lanes.length && <p className="mt-2 text-slate-300">{s.phase || 'Starting…'}</p>}
      {s.lanes.map((l) => {
        const q = l.question;
        if (!l.model)
          return (
            <p key={l.lane} className="mt-3 break-words border-t border-[#30363d] pt-2 text-slate-400">
              <span className="text-xs text-violet-300">{l.gpuName}:</span> {l.note || 'nothing to test'}
            </p>
          );
        return (
          <div key={l.lane} className="mt-3 border-t border-[#30363d] pt-2">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <b className="break-all text-slate-100">{niceName(l.model)}</b>
                {l.card || l.gpuName ? <span className="text-xs text-violet-300"> {l.card ?? l.gpuName}</span> : null}
                {l.etaMs ? <span className="text-xs text-slate-400"> about {fmtDuration(l.etaMs)} left on this card</span> : null}
              </div>
              <button className="btn-ghost shrink-0 py-0.5 text-xs" onClick={() => onSkip(l.lane)} title="Leaves this model out of this test and goes on with the next one">
                Skip this model
              </button>
            </div>
            <p className="mt-1 break-words text-slate-200">
              <span aria-hidden="true">{ICON[l.doing]}</span> {doingText(l)}
            </p>
            {q && (
              <>
                <p className="mb-1 mt-1 break-words text-xs text-slate-400">
                  Question {q.nr} of {q.of}: {BENCHES.find((b) => b.key === q.bench)?.label ?? q.bench}
                  {q.level ? ` (${q.level})` : ''}
                  {q.asked ? `, ${q.asked}` : ''}. {clock(q.ms)} on this question{l.limitMs ? `, at most ${clock(l.limitMs)} for one answer` : ''}.
                </p>
                <Bar pct={((q.nr - 1) / q.of) * 100} label={`Questions of ${niceName(l.model)}`} cls="bg-emerald-500" />
              </>
            )}
            {l.doing !== 'waiting' && l.quietMs >= QUIET_MS ? (
              <p className="mt-1 text-xs text-amber-300">⚠ No sign of life for {Math.floor(l.quietMs / 1000)} s.{l.doing === 'loading' ? ' Loading a big model or reading a long text is silent.' : ''}</p>
            ) : (
              <p className="mt-1 text-xs text-slate-500">Last sign of life: {l.quietMs < 1500 ? 'now' : `${Math.floor(l.quietMs / 1000)} s ago`}</p>
            )}
            {l.tail.trim() && <pre className="mt-1 max-h-28 overflow-hidden whitespace-pre-wrap break-words rounded bg-[#0d1117] p-2 text-xs text-slate-300">{l.tail}</pre>}
          </div>
        );
      })}
    </section>
  );
}

export function LiveActivity(p: { active: boolean; start: LiveState; onPause: () => void; onStop: () => void }) {
  const [s, setS] = useState<LiveState>(p.start);
  useEffect(() => {
    if (!p.active) return;
    let on = true;
    let t: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const x = await api<LiveState>('/api/models/bench/live', { quiet: true }).catch(() => null);
      if (!on) return;
      if (x) setS(x);
      t = setTimeout(() => void ask(), 1000);
    };
    void ask();
    return () => {
      on = false;
      clearTimeout(t);
    };
  }, [p.active]);
  const skip = (lane: number) => void api('/api/models/bench/skip', { method: 'POST', body: { lane } }).catch(() => {});
  return <LiveView s={{ ...s, pausing: s.pausing || p.start.pausing }} onPause={p.onPause} onStop={p.onStop} onSkip={skip} />;
}
