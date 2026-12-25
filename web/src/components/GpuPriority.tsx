// R188: who gets the graphics card. Settings → Chat: "conversation first" on/off and the idle minutes; Settings and
// Activity: the last decisions (what was unloaded or held back, and why).
import type { ChatModelSettings } from '@hivemind/shared';
import { useEffect, useState } from 'react';
import { api } from '../api';

interface GpuDecision {
  at: number;
  text: string;
}
interface GpuPriorityState {
  settings: { conversationFirst: boolean; idleMin: number };
  talking: boolean;
  decisions: GpuDecision[];
}

const ago = (at: number) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

/** The last GPU decisions, newest first (a full admin sees them). Polls while it is on screen. */
export function GpuDecisions({ title = 'Graphics card decisions', hideWhenEmpty = false, boxed = false }: { title?: string; hideWhenEmpty?: boolean; boxed?: boolean }) {
  const [state, setState] = useState<GpuPriorityState>();
  useEffect(() => {
    let alive = true;
    const load = () => {
      api<GpuPriorityState>('/api/gpu/priority')
        .then((s) => {
          if (alive) setState(s);
        })
        .catch(() => {});
    };
    load();
    const t = setInterval(load, 10_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  if (!state || (hideWhenEmpty && !state.decisions.length)) return null;
  return (
    <div className={boxed ? 'card space-y-1' : 'space-y-1'}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{title}</span>
        {state.talking && <span className="rounded bg-emerald-900/40 px-1.5 text-xs text-emerald-300">a conversation is going on: it goes first</span>}
      </div>
      {state.decisions.length === 0 ? (
        <p className="text-xs text-slate-500">Nothing moved yet. Models stay loaded while nobody needs the room.</p>
      ) : (
        <ul className="space-y-0.5 text-xs">
          {state.decisions.map((d, i) => (
            <li key={`${d.at}-${i}`} className="flex gap-2 break-words">
              <span className="shrink-0 text-slate-500">{ago(d.at)}</span>
              <span className="min-w-0 text-slate-300">{d.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Settings → Chat: the small "who gets the graphics card" block. */
export function GpuPrioritySettings({ settings, save }: { settings: ChatModelSettings; save: (p: Partial<ChatModelSettings>) => void | Promise<void> }) {
  const g = settings.gpuPriority ?? { conversationFirst: true, idleMin: 3 };
  const [idle, setIdle] = useState(String(g.idleMin));
  useEffect(() => {
    setIdle(String(g.idleMin));
  }, [g.idleMin]);
  const saveIdle = () => {
    const n = Math.round(Number(idle));
    if (!Number.isFinite(n) || n < 1 || n > 60) return setIdle(String(g.idleMin));
    if (n !== g.idleMin) void save({ gpuPriority: { ...g, idleMin: n } });
  };
  return (
    <div className="card space-y-2">
      <div className="font-medium">🎮 Who gets the graphics card</div>
      <p className="text-xs text-slate-500">
        When you talk to HiveBot (or by voice), that goes first. Background work (an agent job, pictures, 3D) is never stopped: it finishes the step it is on, waits while you talk, then goes on.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={g.conversationFirst} onChange={(e) => void save({ gpuPriority: { ...g, conversationFirst: e.target.checked } })} />
        <span>Conversation first</span>
      </label>
      <label className="flex flex-wrap items-center gap-2 text-sm">
        <span>A model counts as unused after</span>
        <input className="input w-16" type="number" min={1} max={60} value={idle} onChange={(e) => setIdle(e.target.value)} onBlur={saveIdle} />
        <span>minutes</span>
      </label>
      <p className="text-xs text-slate-500">Unused models are unloaded only when something else needs the room. Desk models stay loaded.</p>
      <GpuDecisions title="Last decisions" />
    </div>
  );
}
