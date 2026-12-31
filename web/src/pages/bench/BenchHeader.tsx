// The top of the page: one line that says what is tested and what runs now, the "Test models" button, and one "More"
// menu for everything that is needed less often (nightly test, compare, export, privacy, datasheets).
import { useEffect, useRef, useState } from 'react';
import { niceName, statusLine, type ModelRow } from './calc';
import { LiveActivity } from './LiveActivity';
import type { CardCheck, Night, State } from './types';
import { NightLine } from './NightLine';
import { dateText } from './ui';

export type Panel = 'compare' | 'export' | 'privacy' | 'sheets';

/** The test times: from and to (the server's clock), saved at once. */
export function TimesEditor(p: { from: string; to: string; onSave: (from: string, to: string) => void; onCancel: () => void }) {
  const [from, setFrom] = useState(p.from);
  const [to, setTo] = useState(p.to);
  const bad = !from || !to || from === to;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm">
      <span>Only between</span>
      <input type="time" className="input w-[6.5rem] py-0.5" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
      <span>and</span>
      <input type="time" className="input w-[6.5rem] py-0.5" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
      <button className="btn py-0.5" disabled={bad} onClick={() => p.onSave(from, to)}>
        Save
      </button>
      <button className="btn-ghost py-0.5" onClick={p.onCancel}>
        Cancel
      </button>
      {from && from === to && <span className="w-full text-xs text-amber-300">The start and end time must not be the same.</span>}
    </div>
  );
}

/** A test that waits for the test times: until when, and "Run now anyway". */
export function WaitingNote({ st, busy, onNow }: { st: State; busy: boolean; onNow: () => void }) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm text-slate-300">
      <span className="min-w-0 flex-1">
        🕒 <b className="text-amber-200">Waits until {st.window?.from}.</b> Runs only between {st.window?.from} and {st.window?.to}, and goes on by itself then (also after an update). Stop cancels it.
      </span>
      <button className="btn-ghost whitespace-nowrap" disabled={busy} onClick={onNow} title="Starts now and runs until it is done, whatever the time">
        Run now anyway
      </button>
    </div>
  );
}

/** R308: the order of the cards: the first tests the models, the others measure speed. */
export function CardOrder(p: { cards?: CardCheck; running: boolean; busy: boolean; onMeasure: () => void; onMissing?: () => void }) {
  const { cards: c } = p;
  return (
    <div className="mt-1 text-xs text-slate-400">
      {c ? (
        <>
          <span title={`Measured ${dateText(c.at)} with ${c.models.map(niceName).join(' and ')}`}>Cards, the fastest first (it does the tests):</span>
          <ol className="flex flex-wrap gap-x-4">
            {c.cards.map((x, i) => (
              <li key={x.uuid}>
                {i + 1}. <b className="font-normal text-violet-300">{x.label}</b> {x.tps} tokens/s writing{x.read ? `, ${x.read} reading` : ''}
              </li>
            ))}
          </ol>
        </>
      ) : (
        'How fast each graphics card is was not measured yet.'
      )}
      {!p.running && (
        <span className="mt-1 flex flex-wrap gap-2">
          <button className="btn-ghost py-0.5 text-xs" disabled={p.busy} onClick={p.onMeasure}>
            {c ? 'Measure the cards again' : 'Measure the cards'}
          </button>
          {!!c?.left && p.onMissing && (
            <button className="btn-ghost py-0.5 text-xs" disabled={p.busy} onClick={p.onMissing} title="About a minute each. No model is tested again for it.">
              Measure the missing speeds ({c.left})
            </button>
          )}
        </span>
      )}
    </div>
  );
}

export function BenchHeader(p: {
  st: State | null;
  /** The page is on screen: only then the live lines are asked for. */
  active?: boolean;
  rows: ModelRow[];
  busy: boolean;
  onTest: () => void;
  onMissing?: () => void;
  /** Measure how fast each card is. */
  onCards?: () => void;
  onPause: () => void;
  onContinue: () => void;
  onStop: () => void;
  onPanel: (x: Panel) => void;
  onNightly: (on: boolean) => void;
  onNightlyBig?: (on: boolean) => void;
  /** Save new test times (takes effect at once for a test that waits for them). */
  onTimes?: (from: string, to: string) => void;
  night?: Night | null;
}) {
  const { st } = p;
  const [menu, setMenu] = useState(false);
  const [editTimes, setEditTimes] = useState(false);
  const byTimes = st?.status === 'paused' && st.pausedBy === 'window';
  const canChangeTimes = !!st?.window && !!p.onTimes && st.status === 'paused' && (byTimes || !!st.timed);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const off = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setMenu(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setMenu(false);
    document.addEventListener('mousedown', off);
    window.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', off);
      window.removeEventListener('keydown', esc);
    };
  }, [menu]);
  const running = st?.status === 'running';
  const item = 'block w-full rounded px-3 py-2 text-left text-sm hover:bg-[#21262d]';
  const panel = (x: Panel) => () => {
    setMenu(false);
    p.onPanel(x);
  };

  return (
    <div className="mb-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">Model test</h2>
        <span className="ml-auto flex flex-wrap items-center gap-2">
          {!running && p.onMissing && !!p.night?.missing && (
            <button className="btn whitespace-nowrap" onClick={p.onMissing} disabled={p.busy} title="Only what was never tested or broke off. Scores that are there stay.">
              Test what is missing ({p.night.missing})
            </button>
          )}
          {running ? null : st?.status === 'paused' ? (
            <>
              {!byTimes && (
                <button className="btn whitespace-nowrap" onClick={p.onContinue}>
                  ▶ Continue ({st.done} of {st.total} done)
                </button>
              )}
              {canChangeTimes && (
                <button className="btn-ghost whitespace-nowrap" onClick={() => setEditTimes((x) => !x)} aria-expanded={editTimes}>
                  Change times
                </button>
              )}
              <button className="btn-ghost whitespace-nowrap" onClick={p.onTest} disabled={p.busy} title="A new test takes the place of the paused one">
                Test models
              </button>
              <button className="btn-ghost" onClick={p.onStop} title={byTimes ? 'Cancel the planned test' : 'Forget the paused test'}>
                Stop
              </button>
            </>
          ) : (
            <button className="btn whitespace-nowrap" onClick={p.onTest} disabled={p.busy || !st}>
              Test models
            </button>
          )}
          <div className="relative" ref={box}>
            <button className="btn-ghost" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              More ▾
            </button>
            {menu && (
              <div role="menu" className="absolute right-0 z-30 mt-1 w-72 max-w-[calc(100vw-1.5rem)] rounded-md border border-[#30363d] bg-[#161b22] p-1 shadow-xl">
                <label className="flex items-start gap-2 rounded px-3 py-2 text-sm hover:bg-[#21262d]" title="Starts by itself in the test times, when no chat or picture job runs">
                  <input type="checkbox" className="mt-1" checked={st?.nightlyOn !== false} onChange={(e) => p.onNightly(e.target.checked)} />
                  <span>
                    🌙 Test new models by itself every night
                    <span className="block text-xs text-slate-400">Only what was never tested. A newer test or app version is no reason.</span>
                    {st?.nightly && (
                      <span className="block text-xs text-slate-400">
                        Last run ({dateText(st.nightly.at)}): {st.nightly.tested.length} model{st.nightly.tested.length === 1 ? '' : 's'} tested.
                      </span>
                    )}
                  </span>
                </label>
                {p.onNightlyBig && st?.nightlyOn !== false && (
                  <label className="flex items-start gap-2 rounded px-3 py-2 pl-8 text-sm hover:bg-[#21262d]">
                    <input type="checkbox" className="mt-1" checked={st?.nightlyBig === true} onChange={(e) => p.onNightlyBig!(e.target.checked)} />
                    <span>
                      Big memory too (slow)
                      <span className="block text-xs text-slate-400">Texts from 128K to 1M tokens. Fewer models get their turn in a night.</span>
                    </span>
                  </label>
                )}
                <button role="menuitem" className={item} onClick={panel('compare')}>
                  ⇄ Compare models…
                </button>
                <button role="menuitem" className={item} onClick={panel('export')} disabled={!st?.results.length}>
                  ⤓ Export results (Markdown, Excel, CSV, JSON)…
                </button>
                <button role="menuitem" className={item} onClick={panel('privacy')}>
                  🔒 Privacy test and ComfyUI node check…
                </button>
                <button role="menuitem" className={item} onClick={panel('sheets')}>
                  📄 Model datasheets (your 👍 / 👎 per model)…
                </button>
              </div>
            )}
          </div>
        </span>
      </div>
      <p className="mt-1 text-sm text-slate-300">{statusLine(st, p.rows, Date.now(), dateText)}</p>
      <NightLine n={p.night} />
      {st && p.onCards && (st.cards || (st.gpus?.filter((g) => g.value !== 'cpu').length ?? 0) > 1) && <CardOrder cards={st.cards} running={running} busy={p.busy} onMeasure={p.onCards} onMissing={p.night?.missing ? undefined : p.onMissing} />}
      {editTimes && canChangeTimes && st?.window && (
        <TimesEditor
          from={st.window.from}
          to={st.window.to}
          onSave={(f, t) => {
            p.onTimes?.(f, t);
            setEditTimes(false);
          }}
          onCancel={() => setEditTimes(false)}
        />
      )}
      {running && st && <LiveActivity active={p.active !== false} start={{ ...st, lanes: [] }} onPause={p.onPause} onStop={p.onStop} />}
    </div>
  );
}
