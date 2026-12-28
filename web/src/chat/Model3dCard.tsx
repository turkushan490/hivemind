// R157: a 3D model made in the chat (make_3d_model / Sculta): the preview picture first, a real 3D view (three.js,
// loaded only then), its size, parts, whether it is fit for 3D printing, and a download per format.
// R159: the GLB / STL / OBJ / 3MF button opens the model in the chat's 3D view (where marks can be painted); a separate,
// clearly labelled ⤓ button downloads it. "v1 | v2 | v3" opens another version of the same model. A version made from
// marks says what code saw at each mark ("Marks: 1 changed, 2 not changed").
// A share page shows the picture and the facts only (the model files and the paint tools stay the owner's).
import type { Model3dCard as Card } from '@hivemind/shared';
import { marksResultLine } from '@hivemind/shared';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ChunkBoundary } from '../components/ChunkBoundary';
import { useVideo, videoByItself } from './buildVideoStore';
import { fileUrl } from '../components/AnswerView';
import { cardFacts, chatIdOfPath, webglAvailable } from './model3d';
import { cardViewFile, open3d, useChatCards, versionsOf } from './model3dView';

const MeshFilmPlayer = lazy(() => import('./MeshFilmPlayer').then((m) => ({ default: m.MeshFilmPlayer })));
const HowItWasMade = lazy(() => import('./Build3dPlayer').then((m) => ({ default: m.HowItWasMade })));

/** R186: a model made from a picture: the picture it was made from and the other sides, and how it was made. */
function MeshStrip({ model, title, onOpenImage }: { model: Card; title: string; onOpenImage?: (path: string) => void }) {
  const mesh = model.mesh!;
  const others = (mesh.views ?? []).filter((p) => p !== model.preview).slice(0, 3);
  // R195: built from checked sides: those four pictures, each named; else the picture and other renders.
  const sideName: Record<string, string> = { front: 'Front', left: 'Left', back: 'Back', right: 'Right' };
  const thumbs = mesh.sides?.length
    ? mesh.sides.slice(0, 4).map((s) => ({ path: s.path, label: `${sideName[s.side] ?? s.side} side picture`, tag: sideName[s.side] ?? s.side }))
    : [{ path: mesh.picture, label: `The picture it was made from${mesh.from ? `: ${mesh.from}` : ''}`, tag: 'Source' }, ...others.map((p, i) => ({ path: p, label: `Another side (${i + 1})`, tag: '' }))];
  const print = mesh.print;
  return (
    <div className="space-y-1" data-testid="model3d-mesh">
      <div className="grid grid-cols-4 gap-1">
        {thumbs.map((t) => (
          <button key={t.path} className="relative overflow-hidden rounded border border-[#30363d] bg-black" onClick={() => onOpenImage?.(t.path)} title={t.label} aria-label={`${title}: ${t.label}`}>
            <img src={fileUrl(t.path)} alt={t.label} loading="lazy" className="aspect-square w-full object-contain" />
            {t.tag && <span className="absolute bottom-0 left-0 right-0 bg-black/60 text-center text-[10px] text-slate-200">{t.tag}</span>}
          </button>
        ))}
      </div>
      <div className="px-0.5 text-[11px] text-slate-400">
        🖼 Made from <span className="break-words text-slate-200" data-testid="model3d-from">{mesh.from ?? 'a picture'}</span>
        {mesh.sides?.length ? ` (${mesh.sides.length} sides)` : mesh.multi ? ' (several sides)' : ''} on ComfyUI, {mesh.quality === 'good' ? 'good quality' : 'draft quality'}. Ask to improve it: a new version is only kept when it looks better.
      </div>
      {mesh.sidesLeftOut && <div className="break-words px-0.5 text-[11px] text-amber-300/90">Left out as a side: {mesh.sidesLeftOut}</div>}
      {mesh.sideCompare && <div className="break-words px-0.5 text-[11px] text-slate-400" data-testid="model3d-sides">👁 Each side against its picture: {mesh.sideCompare}</div>}
      {mesh.compared && <div className="px-0.5 text-[11px] text-slate-400">⚖ Compared with the version before: {mesh.compared}</div>}
      {print && (
        <div className={`break-words px-0.5 text-[11px] ${print.ok ? 'text-emerald-300' : 'text-amber-300'}`} data-testid="model3d-printready" title={print.steps?.join('\n')}>
          🖨 {print.text.charAt(0).toUpperCase() + print.text.slice(1)}
          {print.ok && print.steps?.length ? <span className="text-slate-400"> · {print.steps.join(' · ')}</span> : null}
          {print.notes?.length ? <span className="text-amber-300/90"> · {print.notes.join(' · ')}</span> : null}
        </div>
      )}
    </div>
  );
}

export function Model3dCard({ model, own, onOpenImage }: { model: Card; own?: boolean; onOpenImage?: (path: string) => void }) {
  const f = cardFacts(model);
  const webgl = useMemo(() => webglAvailable(), []);
  const { cards } = useChatCards();
  const [film, setFilm] = useState(false);
  const view = cardViewFile(model);
  const canView = !!own && !!view && webgl;
  const chatId = chatIdOfPath(view?.path ?? model.script ?? '');
  const openFile = (c: Card, path: string, bytes?: number) => {
    if (chatId) open3d({ chatId, path, name: path.split('/').pop() ?? path, ...(bytes !== undefined && { bytes }), card: c });
  };
  // R295: made from a picture: no steps; its film is that picture and the finished model all around.
  const glb = model.mesh && model.files.find((x) => x.format === 'glb')?.path;
  const mesh = glb && /\.mesh\.json$/.test(model.script ?? '') ? { picture: model.mesh!.picture, glb, ...(model.mesh!.from && { from: model.mesh!.from }) } : undefined;
  const filmPath = model.build?.path ?? (mesh && model.script);
  // R292: made by Blender from a script: its steps are kept with it, or (an older model) can be made again.
  const canFilm = !!own && webgl && !!chatId && (!!filmPath || (!model.mesh && /\.py$/.test(model.script ?? '')));
  // Its video is made by itself, as soon as the card is really on the screen.
  const video = useVideo(filmPath);
  const card = useRef<HTMLDivElement>(null);
  const build = canFilm ? filmPath : undefined;
  const source = useRef(mesh);
  source.current = mesh;
  useEffect(() => {
    const el = card.current;
    if (!el || !build || !chatId) return;
    const io = new IntersectionObserver((x) => {
      if (!x.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void videoByItself(chatId, build, f.title, source.current);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [build, chatId, f.title]);
  const versions = canView ? versionsOf(cards, model) : [];
  const marks = marksResultLine(model.marks);
  return (
    <div ref={card} className="space-y-2 rounded-lg border border-[#30363d] bg-[#0d1117] p-2" data-testid="model3d-card">
      {film && chatId && (
        <ChunkBoundary onClose={() => setFilm(false)}>
          <Suspense fallback={<div className="p-3 text-sm text-slate-400">Loading the film…</div>}>
            {mesh && !model.build ? (
              <MeshFilmPlayer chat={chatId} title={f.title} path={model.script} mesh={mesh} onClose={() => setFilm(false)} />
            ) : (
              <HowItWasMade chat={chatId} title={f.title} path={model.build?.path} script={model.script} onClose={() => setFilm(false)} />
            )}
          </Suspense>
        </ChunkBoundary>
      )}
      {!film && model.preview && (
        <button className="block w-full overflow-hidden rounded-md border border-[#30363d] bg-black" onClick={() => onOpenImage?.(model.preview!)} title={model.mesh ? `${f.title}: front` : `${f.title}: four views`}>
          <img src={fileUrl(model.preview)} alt={model.mesh ? `${f.title}: the 3D model from the front` : `${f.title}: front, side, top and 3D view`} loading="lazy" className="mx-auto aspect-square w-full max-w-md object-contain" />
        </button>
      )}
      {model.mesh && <MeshStrip model={model} title={f.title} onOpenImage={onOpenImage} />}
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-0.5">
        <span className="min-w-0 break-words text-sm font-semibold text-slate-100">🧊 {f.title}</span>
        {f.size && <span className="text-sm tabular-nums text-slate-300">{f.size}</span>}
        <span className="text-xs text-slate-400">{f.parts}</span>
        <span className={`text-xs ${f.print.state === 'ready' ? 'text-emerald-300' : f.print.state === 'closed' ? 'text-slate-400' : 'text-amber-300'}`} title={f.print.title} data-testid="model3d-print">
          {f.print.text}
        </span>
      </div>
      {f.asked && (
        <div className={`px-0.5 text-xs tabular-nums ${model.sizes?.every((s) => s.ok) ? 'text-emerald-300' : 'text-amber-300'}`} data-testid="model3d-asked">
          📏 {f.asked}
        </div>
      )}
      {f.fits && (
        <div className={`break-words px-0.5 text-xs tabular-nums ${model.fits?.every((x) => x.ok) ? 'text-emerald-300' : 'text-amber-300'}`} data-testid="model3d-fits" title={model.fits?.map((x) => x.text).join('\n')}>
          📐 {f.fits}
        </div>
      )}
      {marks && (
        <div className={`px-0.5 text-xs ${model.marks?.every((m) => m.changed) ? 'text-emerald-300' : 'text-amber-300'}`} data-testid="model3d-marks" title="Code only sees THAT the surface at a mark changed, not whether it is what you meant">
          🎨 {marks}
        </div>
      )}
      {f.unchecked && <div className="px-0.5 text-[11px] text-slate-400">{f.unchecked}</div>}
      {f.assumed && <div className="px-0.5 text-[11px] text-slate-400">No size was given: this size is an assumption. Give one size (e.g. the height) to scale it.</div>}
      {!!model.bones && <div className="px-0.5 text-[11px] text-slate-400">🦴 The Blender file has a skeleton ({model.bones} bones): pose or animate it there, or ask here for another pose</div>}
      {model.looked && <div className="px-0.5 text-[11px] text-slate-400">👁 A vision model looked: {model.looked}</div>}
      {model.warnings?.length ? <div className="px-0.5 text-[11px] text-amber-300/90">⚠ {model.warnings.join(' · ')}</div> : null}
      {own && (
        <div className="flex flex-wrap gap-1.5">
          {canFilm && !film && (
            <button className="min-h-11 rounded-md border border-emerald-500/50 bg-emerald-500/15 px-3 py-2 text-sm text-emerald-100 hover:bg-emerald-500/30" onClick={() => setFilm(true)} title={mesh ? `The picture ${f.title} was made from, then the model all around` : `Watch how ${f.title} was made, step by step`} data-testid="model3d-film">
              ▶ How it was made
            </button>
          )}
          {!film && video && 'share' in video && <span className="flex min-h-11 items-center rounded-md border border-[#30363d] px-3 text-sm text-slate-400">🎬 Making the video… {Math.round(video.share * 100)}%</span>}
          {!film && video && 'path' in video && (
            <a className="flex min-h-11 items-center rounded-md border border-[#30363d] bg-[#161b22] px-3 text-sm text-slate-100 hover:bg-[#21262d]" href={fileUrl(video.path, false)} download={video.name} data-testid="model3d-video">
              ⤓ Video
            </a>
          )}
          {canView && view && (
            <button className="min-h-11 rounded-md border border-indigo-500/50 bg-indigo-500/15 px-3 py-2 text-sm text-indigo-100 hover:bg-indigo-500/30" onClick={() => openFile(model, view.path, view.bytes)} aria-label={`Open ${f.title} in the 3D view: turn it around and paint marks`}>
              🧊 3D view · paint marks
            </button>
          )}
          {f.downloads.map((d) => {
            const opens = d.view && canView;
            return (
              <span key={d.path} className="flex items-stretch overflow-hidden rounded-md border border-[#30363d] bg-[#161b22]">
                {opens && (
                  <button className="flex min-h-11 items-center px-3 text-sm text-slate-100 hover:bg-indigo-500/20" onClick={() => openFile(model, d.path, d.bytes)} title={`Open ${d.name} in the 3D view`} aria-label={`Open ${d.name} in the 3D view`}>
                    🧊 {d.label}
                  </button>
                )}
                <a href={fileUrl(d.path, false)} download={d.name} className={`flex min-h-11 items-center gap-1.5 px-3 text-sm text-slate-100 hover:bg-[#21262d] ${opens ? 'border-l border-[#30363d]' : ''}`} title={d.title} aria-label={d.title}>
                  <span className="text-indigo-300">⤓</span> {opens ? 'Download' : d.label}
                  {d.size && <span className="text-[11px] text-slate-500">{d.size}</span>}
                </a>
              </span>
            );
          })}
        </div>
      )}
      {versions.length > 1 && (
        <div className="flex flex-wrap items-center gap-1 px-0.5 text-xs text-slate-400" role="group" aria-label={`Versions of ${model.name}`}>
          Versions:
          {versions.map((c) => {
            const vf = cardViewFile(c)!;
            const here = c.version === model.version;
            return (
              <button key={c.version} className={`min-h-9 min-w-9 rounded border px-2 ${here ? 'border-indigo-400 text-indigo-100' : 'border-[#30363d] text-slate-300 hover:bg-[#21262d]'}`} aria-label={`Open version ${c.version} in the 3D view`} onClick={() => openFile(c, vf.path, vf.bytes)}>
                v{c.version}
              </button>
            );
          })}
        </div>
      )}
      {own && view && !webgl && <div className="px-0.5 text-[11px] text-slate-500">This browser has no WebGL, so there is no 3D view: the picture shows the model.</div>}
    </div>
  );
}
