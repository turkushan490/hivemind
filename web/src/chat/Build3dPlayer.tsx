// R292: Blender at work. LivePlayer follows a build while it runs; HowItWasMade plays a finished one (10 to 25 seconds and
// a full turn at the end) with play, a slider, speed and "Download video". Both draw with buildScene.ts. The video is
// drawn here, picture by picture, and made into an .mp4 by ffmpeg on the server.
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { fileUrl } from '../components/AnswerView';
import { BuildScene } from './buildScene';
import { angleAt, clockOf, liveStep, readLines, stepText, type Step, type Steps, whereAt } from './buildSteps';

const EMPTY: Steps = { steps: [] };
const calmNow = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const BTN = 'flex min-h-11 min-w-11 items-center justify-center rounded-md border border-[#30363d] bg-[#161b22] px-3 text-sm text-slate-100 hover:bg-[#21262d] disabled:opacity-50';

/** A picture surface that draws while it is on screen. frame(dt) → the moment to draw, or null to leave it. */
function Stage({ steps, whole, frame, children }: { steps: readonly Step[]; whole: boolean; frame: (dt: number) => { k: number; u: number; angle: number }; children?: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const scene = useRef<BuildScene | null>(null);
  const tick = useRef(frame);
  tick.current = frame;
  const [free, setFree] = useState(false);
  const [why, setWhy] = useState('');
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    // A canvas of its own for every start: a closed one cannot draw again.
    const cv = document.createElement('canvas');
    cv.className = 'block h-full w-full';
    el.prepend(cv);
    let s: BuildScene;
    try {
      s = new BuildScene(cv, { touch: true, ratio: Math.min(window.devicePixelRatio || 1, window.innerWidth < 700 ? 1.5 : 2) });
    } catch (e) {
      cv.remove();
      setWhy((e as Error).message || 'This browser cannot show 3D');
      return;
    }
    scene.current = s;
    s.onFree = () => setFree(true);
    const fit = () => s.size(el.clientWidth || 320, el.clientHeight || 240);
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    let seen = true;
    const io = new IntersectionObserver((x) => (seen = x.at(-1)!.isIntersecting));
    io.observe(el);
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      // 40 pictures a second is plenty, and saves a phone's battery; nothing is drawn while it is off the screen.
      if (now - last < 24) return;
      const dt = Math.min(0.25, (now - last) / 1000);
      last = now;
      if (!seen) return;
      const at = tick.current(dt);
      s.draw(at.k, at.u, at.angle, calmNow());
    };
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      s.dispose();
      cv.remove();
      scene.current = null;
    };
  }, []);
  // Before the first drawing, and whenever steps come in.
  useEffect(() => scene.current?.load(steps, whole), [steps, whole]);
  return (
    <div ref={wrap} className="relative aspect-[4/3] w-full overflow-hidden rounded-md border border-[#30363d] bg-[#10151d] sm:aspect-video" data-testid="build3d-stage">
      {why && <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-sm text-slate-400">{why}</div>}
      {children}
      {free && (
        <button
          className="absolute right-2 top-2 min-h-9 rounded-md border border-[#30363d] bg-[#161b22]/90 px-2 text-xs text-slate-200"
          onClick={() => {
            if (scene.current) scene.current.free = false;
            setFree(false);
          }}
        >
          Follow again
        </button>
      )}
    </div>
  );
}

function StepList({ data, at }: { data: Steps; at: number }) {
  const box = useRef<HTMLOListElement>(null);
  const lines = useMemo(() => (data.script ?? '').split('\n'), [data.script]);
  useEffect(() => {
    const el = box.current;
    const row = el?.children[Math.max(0, at)] as HTMLElement | undefined;
    if (el && row) el.scrollTop = row.offsetTop - el.clientHeight / 2;
  }, [at, data.steps.length]);
  return (
    <ol ref={box} className="relative max-h-44 space-y-0.5 overflow-auto rounded-md border border-[#30363d] bg-[#0d1117] p-1.5 text-xs" data-testid="build3d-steps">
      {data.steps.map((s, i) => (
        <li key={s.n} className={`rounded px-1.5 py-1 ${i === at ? 'bg-indigo-500/20 text-slate-100' : i < at ? 'text-slate-400' : 'text-slate-600'}`}>
          <span className="tabular-nums text-slate-500">{i + 1}.</span> {stepText(s)}
          {i === at && s.line > 0 && lines[s.line - 1]?.trim() && <div className="mt-0.5 truncate font-mono text-[11px] text-sky-300/80">{lines[s.line - 1].trim()}</div>}
        </li>
      ))}
    </ol>
  );
}

const Caption = ({ children }: { children: ReactNode }) => <div className="pointer-events-none absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/75 to-transparent px-3 pb-2 pt-6 text-sm text-slate-100">{children}</div>;

// ---- Live ----------------------------------------------------------------------------------------------------------

interface LiveAnswer {
  state: 'running' | 'done' | 'failed';
  error?: string;
  script?: string;
  name: string;
  lines: string[];
  next: number;
  more: boolean;
}

export function LivePlayer({ chat, build, name, onClose }: { chat: string; build: string; name: string; onClose: () => void }) {
  const [data, setData] = useState<Steps>(EMPTY);
  const [state, setState] = useState<LiveAnswer['state']>('running');
  const [error, setError] = useState('');
  const [at, setAt] = useState(-1);
  const [list, setList] = useState(false);
  const pos = useRef({ k: -1, u: 1, angle: -34 });
  useEffect(() => {
    let gone = false;
    let timer = 0;
    let from = 0;
    let misses = 0;
    const next = async () => {
      let wait = 600;
      try {
        const r = await api<LiveAnswer>(`/api/chats/${encodeURIComponent(chat)}/build3d/${encodeURIComponent(build)}?from=${from}`);
        if (gone) return;
        misses = 0;
        from = r.next;
        if (r.lines.length || r.script !== undefined) setData((d) => readLines({ ...d, ...(r.script !== undefined && { script: r.script }) }, r.lines));
        if (r.more) wait = 0;
        else if (r.state !== 'running') {
          setState(r.state);
          setError(r.error ?? '');
          return;
        }
      } catch {
        if (gone) return;
        // The connection blinked, or an old build that is not kept any more.
        if (++misses > 8) return;
        wait = 1500;
      }
      timer = window.setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [chat, build]);
  const n = data.steps.length;
  const frame = (dt: number) => {
    const p = pos.current;
    p.angle += dt * 9;
    const waiting = n - 1 - p.k;
    if (p.u < 1) p.u = Math.min(1, p.u + dt / liveStep(waiting + 1));
    if (p.u >= 1 && waiting > 0) {
      // Far behind (a page that was opened later): go straight to the last dozen.
      p.k = waiting > 40 ? n - 12 : p.k + 1;
      p.u = 0;
      setAt(p.k);
    }
    return p;
  };
  const now = data.steps[at];
  const over = state !== 'running' && at >= n - 1;
  return (
    <div className="space-y-2 rounded-lg border border-[#30363d] bg-[#0d1117] p-2" data-testid="build3d-live">
      <div className="flex items-center gap-2">
        {over ? (
          <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${state === 'done' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-red-500/20 text-red-300'}`}>{state === 'done' ? 'BUILT' : 'FAILED'}</span>
        ) : (
          <span className="flex items-center gap-1 rounded bg-red-500/20 px-1.5 py-0.5 text-[11px] font-semibold text-red-300">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-red-400" /> LIVE
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-sm text-slate-200">Blender builds {name.replace(/-/g, ' ')}</span>
        <button className={BTN} onClick={() => setList(!list)} aria-expanded={list}>
          Steps
        </button>
        <button className={BTN} onClick={onClose} aria-label="Close the live view">
          ✕
        </button>
      </div>
      <Stage steps={data.steps} whole={false} frame={frame}>
        <Caption>
          {over && state === 'failed' ? (
            <span className="text-red-300">✕ This try failed{error ? `: ${error.slice(0, 200)}` : ''}. The AI fixes it and builds again.</span>
          ) : now ? (
            <>
              <span className="tabular-nums text-slate-400">Step {at + 1} · </span>
              {stepText(now)}
              {over && <span className="text-slate-400"> · the AI looks at it now</span>}
            </>
          ) : (
            'Blender is starting…'
          )}
        </Caption>
      </Stage>
      {list && <StepList data={data} at={at} />}
    </div>
  );
}

// ---- How it was made -----------------------------------------------------------------------------------------------

async function loadSteps(path: string, signal: AbortSignal): Promise<Steps> {
  const res = await fetch(fileUrl(path), { signal });
  if (!res.ok) throw new Error(res.status === 404 ? 'The steps of this model are not there any more' : `The steps could not be fetched (HTTP ${res.status})`);
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser is too old to play it');
  const text = await new Response(res.body!.pipeThrough(new DecompressionStream('gzip'))).text();
  const data = readLines(EMPTY, text.split('\n'));
  if (!data.steps.length) throw new Error('There are no steps to show for this model');
  return data;
}

const W = 1280;
const H = 720;
/** Draws the whole film and sends it to the server, a second at a time. Returns the finished file. */
async function makeVideo(chat: string, path: string, title: string, data: Steps, progress: (share: number) => void, signal: AbortSignal): Promise<{ path: string; name: string }> {
  const base = `/api/chats/${encodeURIComponent(chat)}/build3d/video`;
  const begun = await api<{ video?: string; fps?: number; path?: string; name?: string }>(base, { body: { build: path } });
  if (begun.path) return { path: begun.path, name: begun.name ?? 'video.mp4' };
  const fps = begun.fps ?? 24;
  const gl = document.createElement('canvas');
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d')!;
  const scene = new BuildScene(gl, { ratio: 1 });
  try {
    scene.size(W, H);
    scene.load(data.steps, true);
    const clock = clockOf(data.steps);
    const total = Math.round(clock.total * fps);
    const send = async (q: string, body?: Blob) => {
      const r = await fetch(`${base}/${begun.video}?${q}`, { method: 'POST', signal, ...(body && { body, headers: { 'content-type': 'application/octet-stream' } }) });
      const j = (await r.json().catch(() => ({}))) as { error?: string; path?: string; name?: string };
      if (!r.ok) throw new Error(j.error ?? `The video could not be made (HTTP ${r.status})`);
      return j;
    };
    let batch: Blob[] = [];
    // One second goes up while the next one is drawn.
    let sending: Promise<unknown> = Promise.resolve();
    for (let i = 0; i < total; i++) {
      if (signal.aborted) throw new DOMException('Stopped', 'AbortError');
      const t = i / fps;
      const { k, u } = whereAt(clock, t);
      scene.draw(k, u, angleAt(clock, t));
      g.drawImage(gl, 0, 0, W, H);
      const shade = g.createLinearGradient(0, H - 130, 0, H);
      shade.addColorStop(0, 'rgba(0,0,0,0)');
      shade.addColorStop(1, 'rgba(0,0,0,.7)');
      g.fillStyle = shade;
      g.fillRect(0, H - 130, W, 130);
      g.fillStyle = '#e6edf3';
      g.font = '600 30px system-ui, sans-serif';
      g.fillText(k < 0 ? title : t >= clock.built ? title : stepText(data.steps[k]), 40, H - 44, W - 260);
      if (k >= 0 && t < clock.built) {
        g.fillStyle = '#8b949e';
        g.font = '22px system-ui, sans-serif';
        g.textAlign = 'right';
        g.fillText(`${k + 1} / ${data.steps.length}`, W - 40, H - 44);
        g.textAlign = 'left';
      }
      // toBlob waits for an idle moment of the browser (0.4 s a picture here); this takes a few milliseconds.
      const b64 = atob(cv.toDataURL('image/jpeg', 0.82).split(',')[1] ?? '');
      if (!b64) throw new Error('This browser could not draw the video');
      batch.push(new Blob([Uint8Array.from(b64, (c) => c.charCodeAt(0))]));
      if (i % 4 === 3) await new Promise((r) => setTimeout(r, 0));
      if (batch.length === fps || i === total - 1) {
        await sending;
        const n = batch.length;
        sending = send(`n=${n}`, new Blob(batch));
        sending.catch(() => {});
        batch = [];
        progress(i / total);
      }
    }
    await sending;
    const done = await send('end=1');
    return { path: done.path!, name: done.name ?? 'video.mp4' };
  } catch (e) {
    void api(`${base}/${begun.video}`, { method: 'DELETE' }).catch(() => {});
    throw e;
  } finally {
    scene.dispose();
  }
}

export function HowItWasMade({ chat, title, path: known, script, onClose }: { chat: string; title: string; path?: string; script?: string; onClose: () => void }) {
  const [path, setPath] = useState(known);
  const [data, setData] = useState<Steps>(EMPTY);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [list, setList] = useState(false);
  const [shown, setShown] = useState({ t: 0, k: -1 });
  const [video, setVideo] = useState<{ share: number } | { path: string; name: string } | { error: string } | undefined>();
  const at = useRef(0);
  const stop = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    void (async () => {
      try {
        const p = known ?? (await api<{ path: string }>(`/api/chats/${encodeURIComponent(chat)}/build3d/remake`, { body: { script } })).path;
        const d = await loadSteps(p, ctl.signal);
        if (ctl.signal.aborted) return;
        setPath(p);
        setData(d);
      } catch (e) {
        if (!ctl.signal.aborted) setError((e as Error).message);
      }
    })();
    return () => ctl.abort();
  }, [chat, known, script]);
  useEffect(() => () => stop.current?.abort(), []);
  const clock = useMemo(() => clockOf(data.steps), [data]);
  const n = data.steps.length;
  const frame = (dt: number) => {
    if (n && playing) {
      at.current = Math.min(clock.total, at.current + dt * speed);
      if (at.current >= clock.total) setPlaying(false);
    }
    const w = whereAt(clock, at.current);
    if (w.k !== shown.k || Math.abs(at.current - shown.t) > 0.1 || (at.current >= clock.total && shown.t !== clock.total)) setShown({ t: at.current, k: w.k });
    return { ...w, angle: angleAt(clock, at.current) };
  };
  const go = (t: number) => {
    at.current = t;
    setShown({ t, k: whereAt(clock, t).k });
  };
  const film = async () => {
    if (!path) return;
    const ctl = new AbortController();
    stop.current = ctl;
    setPlaying(false);
    setVideo({ share: 0 });
    try {
      const f = await makeVideo(chat, path, title, data, (share) => setVideo({ share }), ctl.signal);
      setVideo(f);
      const a = document.createElement('a');
      a.href = fileUrl(f.path, false);
      a.download = f.name;
      a.click();
    } catch (e) {
      setVideo(ctl.signal.aborted ? undefined : { error: (e as Error).message });
    }
  };
  const making = video && 'share' in video ? video : undefined;
  const now = data.steps[shown.k];
  return (
    <div className="space-y-2" data-testid="build3d-film">
      <Stage steps={data.steps} whole frame={frame}>
        <Caption>{error ? <span className="text-amber-300">{error}</span> : !n ? (known ? 'Loading…' : 'Blender builds it once more to see every step…') : shown.t >= clock.built ? title : now ? stepText(now) : title}</Caption>
      </Stage>
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          className={BTN}
          disabled={!n}
          onClick={() => {
            if (!playing && at.current >= clock.total) go(0);
            setPlaying(!playing);
          }}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❚❚' : '▶'}
        </button>
        <input type="range" className="h-11 min-w-32 flex-1 accent-indigo-500" min={0} max={clock.total} step={0.05} value={shown.t} disabled={!n} aria-label="Where in the film" onChange={(e) => (setPlaying(false), go(Number(e.target.value)))} />
        <span className="w-12 text-right text-xs tabular-nums text-slate-400">{n ? `${Math.max(0, shown.k + 1)}/${n}` : ''}</span>
        <button className={BTN} disabled={!n} onClick={() => setSpeed(speed === 1 ? 2 : speed === 2 ? 0.5 : 1)} aria-label={`Speed ${speed}`}>
          {speed === 0.5 ? '½×' : `${speed}×`}
        </button>
        <button className={BTN} disabled={!n} onClick={() => setList(!list)} aria-expanded={list}>
          Steps
        </button>
        {making ? (
          <button className={BTN} onClick={() => stop.current?.abort()}>
            Making the video… {Math.round(making.share * 100)}% · Stop
          </button>
        ) : video && 'path' in video ? (
          <a className={BTN} href={fileUrl(video.path, false)} download={video.name}>
            ⤓ Video
          </a>
        ) : (
          <button className={BTN} disabled={!n} onClick={() => void film()} title="Makes an .mp4 of this film and downloads it">
            ⤓ Download video
          </button>
        )}
        <button className={BTN} onClick={onClose} aria-label="Close the film">
          ✕
        </button>
      </div>
      {video && 'error' in video && <div className="text-xs text-amber-300">{video.error}</div>}
      {list && <StepList data={data} at={shown.k} />}
    </div>
  );
}
