// R157: a 3D model made in the chat (make_3d_model / Sculta): the preview picture first, "Turn it around" for a real 3D
// view (three.js, loaded only then), its size, parts, whether it is fit for 3D printing, and a download per format.
// A share page shows the picture and the facts only (the model files stay the owner's).
import type { Model3dCard as Card } from '@hivemind/shared';
import { lazy, Suspense, useMemo, useState } from 'react';
import { fileUrl } from '../components/AnswerView';
import { cardFacts, webglAvailable } from './model3d';

const Viewer = lazy(() => import('./Model3dViewer'));

export function Model3dCard({ model, own, onOpenImage }: { model: Card; own?: boolean; onOpenImage?: (path: string) => void }) {
  const f = cardFacts(model);
  const [open, setOpen] = useState(false);
  const webgl = useMemo(() => webglAvailable(), []);
  const canTurn = !!own && !!f.glb && webgl;
  return (
    <div className="space-y-2 rounded-lg border border-[#30363d] bg-[#0d1117] p-2" data-testid="model3d-card">
      {model.preview && (
        <button className="block w-full overflow-hidden rounded-md border border-[#30363d] bg-black" onClick={() => onOpenImage?.(model.preview!)} title={`${f.title}: four views`}>
          <img src={fileUrl(model.preview)} alt={`${f.title}: front, side, top and 3D view`} loading="lazy" className="mx-auto aspect-square w-full max-w-md object-contain" />
        </button>
      )}
      {open && f.glb && (
        <Suspense fallback={<div className="rounded-md border border-[#30363d] p-3 text-sm text-slate-400">Loading the 3D view…</div>}>
          <Viewer url={fileUrl(f.glb, false)} title={f.title} onClose={() => setOpen(false)} />
        </Suspense>
      )}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-0.5">
        <span className="min-w-0 break-words text-sm font-semibold text-slate-100">🧊 {f.title}</span>
        {f.size && <span className="text-sm tabular-nums text-slate-300">{f.size}</span>}
        <span className="text-xs text-slate-400">{f.parts}</span>
        {f.printable ? (
          <span className="text-xs text-emerald-300" title="Every part is watertight (closed)">
            ✓ closed, fit for 3D printing
          </span>
        ) : (
          <span className="text-xs text-amber-300" title="Not every part is watertight">
            ⚠ not closed: check before 3D printing
          </span>
        )}
      </div>
      {f.asked && (
        <div className={`px-0.5 text-xs tabular-nums ${model.sizes?.every((s) => s.ok) ? 'text-emerald-300' : 'text-amber-300'}`} data-testid="model3d-asked">
          📏 {f.asked}
        </div>
      )}
      {f.unchecked && <div className="px-0.5 text-[11px] text-slate-400">{f.unchecked}</div>}
      {f.assumed && <div className="px-0.5 text-[11px] text-slate-400">No size was given: this size is an assumption. Give one size (e.g. the height) to scale it.</div>}
      {model.looked && <div className="px-0.5 text-[11px] text-slate-400">👁 A vision model looked: {model.looked}</div>}
      {model.warnings?.length ? <div className="px-0.5 text-[11px] text-amber-300/90">⚠ {model.warnings.join(' · ')}</div> : null}
      {own && (
        <div className="flex flex-wrap gap-1.5">
          {!open && canTurn && (
            <button className="rounded-md border border-indigo-500/50 bg-indigo-500/15 px-3 py-2 text-sm text-indigo-100 hover:bg-indigo-500/30" onClick={() => setOpen(true)}>
              ⟳ Turn it around
            </button>
          )}
          {f.downloads.map((d) => (
            <a key={d.path} href={fileUrl(d.path, false)} download={d.name} className="flex items-center gap-1.5 rounded-md border border-[#30363d] bg-[#161b22] px-3 py-2 text-sm text-slate-100 hover:border-indigo-500" title={d.title}>
              <span className="text-indigo-300">⤓</span> {d.label}
              {d.size && <span className="text-[11px] text-slate-500">{d.size}</span>}
            </a>
          ))}
        </div>
      )}
      {own && f.glb && !webgl && <div className="px-0.5 text-[11px] text-slate-500">This browser has no WebGL, so there is no 3D view: the picture shows the model.</div>}
    </div>
  );
}
