// R295: "How it was made" of a model made from a picture: the picture, then the model all around.
import { useEffect, useRef, useState } from 'react';
import { fileUrl } from '../components/AnswerView';
import { type MeshSource, saveAs, stopVideo, useVideo, wantVideo } from './buildVideoStore';
import { FILM_S, MeshFilm, meshWords } from './meshFilm';

const BTN = 'flex min-h-11 min-w-11 items-center justify-center rounded-md border border-[#30363d] bg-[#161b22] px-3 text-sm text-slate-100 hover:bg-[#21262d] disabled:opacity-50';

export function MeshFilmPlayer({ chat, title, path, mesh, onClose }: { chat: string; title: string; path: string; mesh: MeshSource; onClose: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [film, setFilm] = useState<MeshFilm>();
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(true);
  const [t, setT] = useState(0);
  const video = useVideo(path);
  const { picture, glb } = mesh;
  useEffect(() => {
    const ctl = new AbortController();
    let made: MeshFilm | undefined;
    MeshFilm.load({ picture, glb }, ctl.signal).then(
      (f) => {
        if (ctl.signal.aborted) return f.dispose();
        made = f;
        setFilm(f);
      },
      (e: Error) => !ctl.signal.aborted && setError(e.message),
    );
    return () => {
      ctl.abort();
      made?.dispose();
    };
  }, [picture, glb]);
  useEffect(() => {
    const g = canvas.current?.getContext('2d');
    if (film && g) film.draw(g, g.canvas.width, g.canvas.height, t);
  }, [film, t]);
  useEffect(() => {
    if (!film || !playing) return;
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      if (now - last < 24) return;
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      setT((x) => Math.min(FILM_S, x + dt));
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [film, playing]);
  useEffect(() => {
    if (t >= FILM_S) setPlaying(false);
  }, [t]);
  return (
    <div className="space-y-2" data-testid="mesh-film">
      <div className="relative aspect-video w-full overflow-hidden rounded-md border border-[#30363d] bg-[#10151d]">
        <canvas ref={canvas} width={1280} height={720} className="block h-full w-full" aria-label={`${title}: the picture it was made from, then the model from every side`} />
        <div className="pointer-events-none absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/75 to-transparent px-3 pb-2 pt-6 text-sm text-slate-100">{error ? <span className="text-amber-300">{error}</span> : film ? meshWords(mesh.from, title, t) : 'Loading…'}</div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          className={BTN}
          disabled={!film}
          onClick={() => {
            if (!playing && t >= FILM_S) setT(0);
            setPlaying(!playing);
          }}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <input type="range" className="h-11 min-w-32 flex-1 accent-indigo-500" min={0} max={FILM_S} step={0.05} value={t} disabled={!film} aria-label="Where in the film" onChange={(e) => (setPlaying(false), setT(Number(e.target.value)))} />
        {video && 'share' in video ? (
          <button className={BTN} onClick={() => stopVideo(path)}>
            Making the video… {Math.round(video.share * 100)}% · Stop
          </button>
        ) : video && 'path' in video ? (
          <a className={BTN} href={fileUrl(video.path, false)} download={video.name}>
            ⤓ Video
          </a>
        ) : (
          <button className={BTN} disabled={!film} onClick={() => void wantVideo(chat, path, title, mesh).then((f) => f && saveAs(f))} title="Makes an .mp4 of this film and downloads it">
            ⤓ Download video
          </button>
        )}
        <button className={BTN} onClick={onClose} aria-label="Close the film">
          ✕
        </button>
      </div>
      {video && 'error' in video && <div className="text-xs text-amber-300">{video.error}</div>}
      <div className="text-xs text-slate-400">Made from a picture in one go: there are no building steps to play.</div>
    </div>
  );
}
