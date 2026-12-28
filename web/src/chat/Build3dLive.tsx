// R292: while the AI builds a 3D model, the chat shows Blender at work: this small part finds the newest build of the
// running answer and loads the player (three.js) only then. Closed or open is remembered per browser.
import type { ChatEvent } from '@hivemind/shared';
import { lazy, Suspense, useMemo, useState } from 'react';
import { ChunkBoundary } from '../components/ChunkBoundary';
import { webglAvailable } from './model3d';

const Player = lazy(() => import('./Build3dPlayer').then((m) => ({ default: m.LivePlayer })));
const KEY = 'hm.build3d.live';
const wanted = () => {
  try {
    return localStorage.getItem(KEY) !== '0';
  } catch {
    return true;
  }
};

/** The newest build of these events, with how it stands. */
export function newestBuild(events: readonly ChatEvent[]) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'build3d') return e;
  }
  return undefined;
}

export function Build3dLive({ events }: { events: readonly ChatEvent[] }) {
  const b = newestBuild(events);
  const [open, setOpen] = useState(wanted);
  const webgl = useMemo(() => !!b && webglAvailable(), [!!b]);
  if (!b || !webgl) return null;
  const set = (v: boolean) => {
    setOpen(v);
    try {
      localStorage.setItem(KEY, v ? '1' : '0');
    } catch {
      /* not remembered then */
    }
  };
  if (!open)
    return (
      <button className="min-h-11 rounded-md border border-emerald-500/50 bg-emerald-500/15 px-3 py-2 text-sm text-emerald-100 hover:bg-emerald-500/30" onClick={() => set(true)}>
        ▶ Watch Blender build it live
      </button>
    );
  return (
    <ChunkBoundary onClose={() => set(false)}>
      <Suspense fallback={<div className="rounded-lg border border-[#30363d] bg-[#0d1117] p-3 text-sm text-slate-400">Loading the live view…</div>}>
        <Player key={b.id} chat={b.chat} build={b.id} name={b.name} onClose={() => set(false)} />
      </Suspense>
    </ChunkBoundary>
  );
}
