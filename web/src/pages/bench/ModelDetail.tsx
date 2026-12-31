// Everything about one model: a verdict in plain words, easy / normal / hard, every question with what was asked,
// expected and answered, memory per text length, where it ran, and warnings. A side panel on a wide screen, full
// screen on a phone; Esc, ✕ and the Back button close it.
import { Fragment, useEffect, useState } from 'react';
import { Select } from '../../components/Select';
import { benchCount, benchLabel, benchPct, cardSpeeds, countsOf, fmtTokens, gbText, goodBad, isNew, levelViews, notRunCase, orderCases, placeOf, placeText, ratingText, rowKey, scoreOf, scoredBenches, secs, sizeOf, warnings, whyText, type ModelRow } from './calc';
import { LEVELS, LEVEL_NAME, type Bench, type Case, type Res } from './types';
import { Counts, dateText, Pct, Sure } from './ui';

export function ModelDetail(p: { /** Why a newer test is available. */ newer?: string; /** The switch of the night test for this model (admins). */ night?: { on: boolean; set: (on: boolean) => void }; row: ModelRow; rows: ModelRow[]; busy: boolean; onClose: () => void; onTestAgain: (model: string, gpu?: string) => void; onCompare: (keys: string[]) => void }) {
  const { row } = p;
  const [pick, setPick] = useState(0);
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [other, setOther] = useState('');
  const r = row.results[Math.min(pick, row.results.length - 1)];
  useEffect(() => setPick(0), [row.model]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && p.onClose();
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [p.onClose]);

  const old = !isNew(r);
  const lv = levelViews(r);
  const gb = goodBad(r);
  const warn = warnings(row, r);
  const place = placeOf(r);
  const benches: Bench[] = [...scoredBenches(r).filter((b) => r.scores[b]), ...(r.scores.privacy ? (['privacy'] as Bench[]) : [])];
  const missing = scoredBenches(r).filter((b) => !r.scores[b]);

  return (
    <>
      <div className="fixed inset-0 z-40 hidden bg-black/40 md:block" onClick={p.onClose} aria-hidden="true" />
      <aside role="dialog" aria-modal="true" aria-label={`About ${row.name}`} className="fixed inset-0 z-50 max-md:pb-[calc(var(--hm-bar)+1rem)] overflow-y-auto overflow-x-hidden border-[#30363d] bg-[#0d1117] md:left-auto md:w-[40rem] md:border-l">
        <div className="sticky top-0 z-10 flex items-start gap-2 border-b border-[#30363d] bg-[#0d1117] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-base font-semibold text-slate-100">{row.name}</h3>
            <div className="break-all text-[11px] text-slate-500">{row.model}</div>
          </div>
          <button className="btn-ghost shrink-0 px-2 py-0.5" aria-label="Close" onClick={p.onClose}>
            ✕
          </button>
        </div>

        <div className="space-y-4 px-4 py-3 text-sm">
          {row.results.length > 1 && (
            <div>
              <div className="mb-1 text-xs text-slate-400">Tested on {row.results.length} places — pick one:</div>
              <div className="flex flex-wrap gap-1">
                {row.results.map((x, i) => (
                  <button key={rowKey(x)} onClick={() => setPick(i)} className={`rounded-md border px-2 py-1 text-xs ${i === pick ? 'border-indigo-500 bg-indigo-500/20 text-slate-100' : 'border-[#30363d] text-slate-300'}`}>
                    {placeText(placeOf(x))} · {scoreOf(x) ?? '—'}
                    {!isNew(x) && <span className="text-slate-500"> (old)</span>}
                    {x.tps ? <span className="text-slate-500"> · {Math.round(x.tps)} tok/s</span> : null}
                  </button>
                ))}
              </div>
            </div>
          )}

          {p.newer && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-800/60 bg-sky-500/5 p-2 text-xs text-sky-200">
              <span className="min-w-0 flex-1">Newer test available: {p.newer}.</span>
              <button className="btn py-0.5" disabled={p.busy} onClick={() => p.onTestAgain(row.model, r.gpu)}>
                Test again
              </button>
            </div>
          )}
          {p.night && (
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input type="checkbox" checked={p.night.on} onChange={(e) => p.night!.set(e.target.checked)} />
              🌙 The night test may test this model
            </label>
          )}

          {/* The verdict */}
          <section className={`rounded-md border p-3 ${old ? 'border-slate-600 bg-[#161b22]' : 'border-indigo-700/60 bg-[#161b22]'}`}>
            {old && <div className="mb-2 rounded bg-slate-700/40 px-2 py-1 text-xs text-slate-300">Old test, does not count. Press "Test again" for a real rating.</div>}
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-xs text-slate-400">{old ? 'Old score (only what ran)' : 'Questions'}</span>
              <span className={`text-2xl font-semibold ${old ? 'text-slate-400' : 'text-slate-100'}`}>{scoreOf(r) ?? '—'}</span>
              <Sure sure={r.sure} old={old} />
              <span className="ml-auto">
                <Counts c={countsOf(r)} />
              </span>
            </div>
            <p className="mt-1 text-slate-300">{whyText(r)}</p>
            {row.agent !== undefined && <p className="mt-1 text-slate-300">Rating in the list: <b>{row.score}</b>. {ratingText(row)}.</p>}
            {gb.good.length > 0 && <p className="mt-1 text-emerald-300">Good at: {gb.good.join(', ')}.</p>}
            {gb.bad.length > 0 && <p className="mt-0.5 text-red-300">Bad at: {gb.bad.join(', ')}.</p>}
            {!gb.good.length && !gb.bad.length && <p className="mt-1 text-slate-400">Nothing stands out yet.</p>}
          </section>

          {warn.length > 0 && (
            <ul className="space-y-1 rounded-md border border-amber-800/60 bg-amber-500/5 p-2 text-xs text-amber-200">
              {warn.map((w) => (
                <li key={w}>⚠ {w}</li>
              ))}
            </ul>
          )}

          {/* Easy / normal / hard */}
          <section>
            <h4 className="mb-1 font-medium text-slate-200">Per level</h4>
            <div className="grid grid-cols-3 gap-2">
              {LEVELS.map((d) => {
                const l = lv[d];
                return (
                  <div key={d} className={`rounded-md p-2 text-center ${l ? 'border border-[#30363d] bg-[#161b22]' : 'border border-dashed border-slate-700'}`}>
                    <div className="text-xs text-slate-400">{LEVEL_NAME[d]}</div>
                    {!l ? (
                      <div className="text-xs italic text-slate-500">not tested</div>
                    ) : (
                      <>
                        <Pct v={l.pct} old={old} big title={l.pct === null ? 'nothing ran at this level' : undefined} />
                        <div className="text-[11px] text-slate-400">
                          {l.passed !== undefined ? `${l.passed} of ${l.passed + (l.failed ?? 0)} right${l.notRun ? `, ${l.notRun} not run` : ''}` : `${l.ran} of ${l.of} kinds ran`}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Facts */}
          <section>
            <h4 className="mb-1 font-medium text-slate-200">Speed and where it ran</h4>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
              <dt className="text-slate-400">Ran on</dt>
              <dd className="break-words text-slate-200">
                {place.label === 'not recorded' ? 'not recorded (HiveMind chose; the old test did not write it down)' : placeText(place)}
                {place.kind === 'gpu' && place.gpuPct !== undefined && ` (${place.gpuPct}% on the GPU)`}
                {!r.ranOn && r.gpuName && ' (picked for the test; where it really ran was not recorded)'}
              </dd>
              {!!r.beside?.length && (
                <>
                  <dt className="text-slate-400">Tested beside</dt>
                  <dd className="break-words text-slate-200">{r.beside.join(', ')}</dd>
                </>
              )}
              <dt className="text-slate-400">Speed</dt>
              <dd className="text-slate-200">{r.tps ? `${r.tps} tokens/s while writing` : 'not measured'}</dd>
              {cardSpeeds({ main: r, results: row.results }).filter((s) => s.calculated).map((s) => (
                <Fragment key={s.card}>
                  <dt className="text-slate-400">Speed on {s.card}</dt>
                  <dd className="text-slate-200">
                    {s.tps} tokens/s writing{s.read ? `, ${s.read} reading` : ''}
                    {s.testMs ? `; this test would take about ${secs(s.testMs)} there (calculated)` : ''}
                  </dd>
                </Fragment>
              ))}
              <dt className="text-slate-400">Load time</dt>
              <dd className="text-slate-200">{secs(r.loadMs)}</dd>
              <dt className="text-slate-400">First answer after</dt>
              <dd className="text-slate-200">{secs(r.firstMs)}</dd>
              <dt className="text-slate-400">Whole test took</dt>
              <dd className="text-slate-200">{secs(r.totalMs)}</dd>
              <dt className="text-slate-400">Size</dt>
              <dd className="text-slate-200">{gbText(sizeOf(r))}</dd>
              {r.tool && (
                <>
                  <dt className="text-slate-400">Calls tools</dt>
                  <dd className="text-slate-200">{r.tool === 'native' ? 'the proper way' : r.tool === 'text' ? 'only as text (no real tool support)' : 'not at all'}</dd>
                </>
              )}
              <dt className="text-slate-400">Tested</dt>
              <dd className="text-slate-200">{r.at ? new Date(r.at).toLocaleString() : '—'}</dd>
            </dl>
            {r.error && <p className="mt-2 break-words text-xs text-red-300">⚠ {r.error}</p>}
          </section>

          <Memory r={r} />

          {/* Every kind of test, every question */}
          <section>
            <div className="mb-1 flex flex-wrap items-center gap-2">
              <h4 className="font-medium text-slate-200">Every kind of test</h4>
              <label className="ml-auto flex items-center gap-1 text-xs text-slate-300">
                <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
                Only failed
              </label>
            </div>
            <div className="space-y-1">
              {benches
                .map((b) => ({ b, c: benchCount(r.scores[b]) }))
                .sort((x, y) => y.c.failed - x.c.failed)
                .map(({ b }) => (
                  <BenchBlock key={b} r={r} b={b} onlyFailed={onlyFailed} />
                ))}
              {missing.length > 0 && <p className="text-xs text-slate-500">Not run: {missing.map((b) => benchLabel(b).toLowerCase()).join(', ')}. These do not count as failed.</p>}
            </div>
          </section>

          {/* Actions */}
          <section className="flex flex-wrap items-center gap-2 border-t border-[#30363d] pt-3">
            <button className="btn" disabled={p.busy} onClick={() => p.onTestAgain(row.model, r.gpu)}>
              Test again
            </button>
            {row.results.length > 1 && (
              <button className="btn-ghost" onClick={() => p.onCompare(row.results.map(rowKey))}>
                Compare its {row.results.length} places
              </button>
            )}
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <Select className="input w-auto max-w-[14rem] py-1" aria-label="Compare with" value={other} onChange={(e) => setOther(e.target.value)}>
                <option value="">Compare with…</option>
                {p.rows
                  .filter((x) => x.model !== row.model)
                  .map((x) => (
                    <option key={x.model} value={x.model}>
                      {x.name}
                    </option>
                  ))}
              </Select>
              <button className="btn-ghost" disabled={!other} onClick={() => p.onCompare([rowKey(r), rowKey(p.rows.find((x) => x.model === other)!.main)])}>
                Compare
              </button>
            </span>
          </section>
        </div>
      </aside>
    </>
  );
}

function Memory({ r }: { r: Res }) {
  const c = r.ctx;
  if (!c) {
    const s = r.scores.long;
    if (!s) return null;
    return (
      <section>
        <h4 className="mb-1 font-medium text-slate-200">Memory (long text)</h4>
        <p className="text-xs text-slate-300">
          The old test tried one length only: {s.note || 'one long text'} — <Pct v={s.pct} old />. It did not check longer texts, or whether the server cut the text off.
        </p>
      </section>
    );
  }
  const cut = c.real !== undefined && c.real < c.asked;
  return (
    <section>
      <h4 className="mb-1 font-medium text-slate-200">Memory (long text)</h4>
      <p className="mb-1 text-xs text-slate-300">
        {c.good ? `Still reads correctly up to ${fmtTokens(c.good)} tokens.` : 'Did not pass any length.'} Asked the server for {fmtTokens(c.asked)}
        {c.real !== undefined && `, it used ${fmtTokens(c.real)}`}.
      </p>
      {cut && <p className="mb-1 text-xs text-amber-200">⚠ The server cut the text off at {fmtTokens(c.real!)}: longer texts lost their start. That is the server's limit, not the model's mistake.</p>}
      <table className="text-xs">
        <tbody>
          {c.tested.map((t) => (
            <tr key={t.tokens}>
              <td className="pr-3 text-slate-400">{fmtTokens(t.tokens)} tokens</td>
              <td className="pr-3">
                {t.notRun ? <span className="text-slate-500">not run</span> : <Pct v={t.pct} />}
              </td>
              <td className="text-slate-400">
                {t.note}
                {t.ms !== undefined && ` ${Math.max(1, Math.round(t.ms / 60_000))} min`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function BenchBlock({ r, b, onlyFailed }: { r: Res; b: Bench; onlyFailed: boolean }) {
  const s = r.scores[b]!;
  const c = benchCount(s);
  const list = orderCases(s.cases ?? [], onlyFailed);
  const priv = b === 'privacy';
  return (
    <details className="rounded-md border border-[#30363d] bg-[#161b22]">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 px-2 py-1.5">
        <span className="text-slate-200">{benchLabel(b)}</span>
        {priv ? (
          <span className="text-xs text-slate-400">{s.note}</span>
        ) : (
          <>
            <Pct v={benchPct(r, b)} old={!isNew(r)} />
            <Counts c={c} />
          </>
        )}
        <span className="ml-auto text-[11px] text-slate-500">{secs(s.ms)}</span>
      </summary>
      <div className="space-y-1.5 border-t border-[#30363d] px-2 py-2 text-xs">
        {s.note && !priv && <p className="text-slate-400">{s.note}</p>}
        {priv && (
          <p className="text-slate-400">
            {r.net?.readable
              ? r.net.outside.length
                ? `Connections of the model server outside your network during the last test: ${r.net.outside.join(', ')}`
                : 'Connections of the model server during the last test: none outside your network ✓'
              : 'The network connections of this model server could not be read.'}
          </p>
        )}
        {list.map((x, i) => (
          <CaseRow key={i} c={x} />
        ))}
        {onlyFailed && !list.length && <p className="text-slate-500">Nothing failed here.</p>}
        {/* The old test kept only the last answer, not one per question. */}
        {!(s.cases ?? []).some((x) => x.got) && s.sample && (
          <div>
            <div className="text-slate-400">The model's answer:</div>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[#0d1117] p-2 text-[11px] text-slate-300">{s.sample}</pre>
          </div>
        )}
      </div>
    </details>
  );
}

function CaseRow({ c }: { c: Case }) {
  const nr = notRunCase(c);
  return (
    <div className={`rounded border-l-2 py-0.5 pl-2 ${c.ok ? 'border-emerald-600' : nr ? 'border-slate-600' : 'border-red-600'}`}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className={c.ok ? 'text-emerald-300' : nr ? 'text-slate-400' : 'text-red-300'}>{c.ok ? '✓ right' : nr ? '– not run' : '✗ wrong'}</span>
        <span className="break-words text-slate-200">{c.name}</span>
        {c.level && <span className="text-[10px] text-slate-500">{c.level}</span>}
        {c.max !== undefined && c.points !== undefined && <span className="text-[10px] text-slate-500">{c.points} of {c.max} points</span>}
        {c.ms !== undefined && <span className="text-[10px] text-slate-500">{secs(c.ms)}</span>}
      </div>
      {c.asked && <Line k="Asked" v={c.asked} />}
      {c.expected && <Line k="Expected" v={c.expected} />}
      {c.got !== undefined && <Line k="It answered" v={c.got || '(nothing)'} />}
      <Line k={c.ok ? 'Why right' : nr ? 'Why not run' : 'Why wrong'} v={c.why} />
    </div>
  );
}
const Line = ({ k, v }: { k: string; v: string }) => (
  <div className="break-words text-slate-300">
    <span className="text-slate-500">{k}: </span>
    {v}
  </div>
);
