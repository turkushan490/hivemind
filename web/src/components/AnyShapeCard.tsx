import { useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../notify';
import { DownloadActions } from './DownloadActions';

interface Status {
  model: boolean;
  installed: boolean;
  ready: boolean;
  canInstall: boolean;
  /** The model file is there but not whole. */
  halfBytes?: number;
  job?: { state: 'running' | 'done' | 'error'; step: string; at: number; of: number; line?: string; error?: string };
}

/** R301: Code-Any-Shape, the helper that makes a first 3D shape from a picture: its Python parts, installed by a button. */
export function AnyShapeCard({ active }: { active: boolean }) {
  const [st, setSt] = useState<Status>();
  const busy = st?.job?.state === 'running';
  const load = () => api<Status>('/api/any-shape', { quiet: true }).then(setSt, () => {});
  useEffect(() => {
    if (!active) return;
    void load();
    const t = setInterval(load, busy ? 2000 : 20_000);
    return () => clearInterval(t);
  }, [active, busy]);
  if (!st) return null;
  const act = async (path: string, method: 'POST' | 'DELETE') => {
    try {
      setSt(await api<Status>(path, { method }));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const says = busy ? `Installing, step ${st.job!.at} of ${st.job!.of}: ${st.job!.step}` : !st.model ? (st.halfBytes ? 'The model file is not complete' : 'The model file is not on this server') : st.ready ? 'Ready: the chat uses it for hard shapes' : st.canInstall ? 'Not installed (about 2 GB)' : 'Needs the Docker image of HiveMind';
  return (
    <section className="min-w-0 space-y-2 rounded border border-[#30363d] p-3 text-sm" data-testid="any-shape">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">First 3D shape from a picture</span>
        <span className={`text-xs ${st.ready ? 'text-emerald-400' : 'text-slate-400'}`}>{says}</span>
        <span className="ml-auto flex gap-2">
          {busy ? (
            <button className="btn-ghost text-xs" onClick={() => confirm('Stop installing? The parts fetched so far are deleted; it starts from the beginning next time.') && void act('/api/any-shape/stop', 'POST')}>Stop</button>
          ) : st.installed ? (
            <button className="btn-ghost text-xs" onClick={() => confirm('Remove the parts of this helper (about 2 GB)?') && void act('/api/any-shape', 'DELETE')}>Remove</button>
          ) : (
            st.model && st.canInstall && <button className="btn-ghost text-xs" onClick={() => void act('/api/any-shape', 'POST')}>{st.job?.state === 'error' ? 'Retry' : 'Install'}</button>
          )}
          {!!st.halfBytes && <DownloadActions what="the 3D model file" running={false} bytes={st.halfBytes} onDelete={() => act('/api/any-shape/model', 'DELETE')} />}
        </span>
      </div>
      {busy && (
        <>
          <div className="h-1.5 overflow-hidden rounded bg-[#21262d]">
            <div className="h-full bg-sky-500" style={{ width: `${Math.round(((st.job!.at - 0.5) / Math.max(1, st.job!.of)) * 100)}%` }} />
          </div>
          {st.job!.line && <div className="truncate text-xs text-slate-500">{st.job!.line}</div>}
        </>
      )}
      {st.job?.state === 'error' && <div className="break-words text-xs text-red-400">{st.job.error}</div>}
      <p className="text-xs text-slate-500">Code-Any-Shape 4B looks at one picture or 3D file and writes a rough start. The chat goes on from it in Blender. It needs 11.5 GB free on one graphics card; without that room the chat builds without it.</p>
    </section>
  );
}
