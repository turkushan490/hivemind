// R219: the card for a page part that could not be loaded after a HiveMind update (see staleChunk.ts). Used by the page's
// crash screen and around the lazy 3D view, so a failed 3D view does not take the whole page (and a recording) with it.
import { Component, type ReactNode } from 'react';
import { reportProblem } from '../notify';
import { busyWith, handleStaleChunk, isStaleChunk, type ChunkVerdict } from '../staleChunk';

const CloseBtn = ({ onClose }: { onClose?: () => void }) =>
  onClose ? (
    <button className="btn-ghost ml-2" onClick={onClose}>
      Close
    </button>
  ) : null;

export function StaleChunkCard({ verdict, error, onClose }: { verdict: ChunkVerdict; error: Error; onClose?: () => void }) {
  if (verdict === 'reload') return <p className="p-3 text-sm text-slate-300">HiveMind was updated. Reloading the page…</p>;
  return (
    <div className="m-2 rounded-lg border border-red-800 bg-red-950/40 p-4 text-sm" role="alert">
      <p className="mb-1 font-semibold text-red-300">A part of the page could not be loaded</p>
      <p className="mb-3 text-slate-300">
        {verdict === 'busy'
          ? `HiveMind was updated while this page was open. Reload the page when ${busyWith() ?? 'what runs now'} is done.`
          : 'HiveMind was updated while this page was open, and a reload did not help. Reload again; if it keeps happening, the server may still be updating.'}
      </p>
      <details className="mb-3 text-xs text-slate-400">
        <summary className="cursor-pointer">Details</summary>
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{error.message}</pre>
      </details>
      <button className="btn" onClick={() => location.reload()}>
        Reload
      </button>
      <CloseBtn onClose={onClose} />
    </div>
  );
}

/** Catches a crash below it. A stale page part gets the reload-once rule; any other crash a short card. */
export class ChunkBoundary extends Component<{ children: ReactNode; onClose?: () => void }, { error?: Error; verdict?: ChunkVerdict }> {
  state: { error?: Error; verdict?: ChunkVerdict } = {};
  static getDerivedStateFromError(error: Error) {
    return { error, verdict: handleStaleChunk(error) };
  }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    if (!isStaleChunk(error)) reportProblem(`Page crashed: ${error.message}`, `${error.stack}\n${info.componentStack ?? ''}`);
  }
  render() {
    const { error, verdict } = this.state;
    if (!error) return this.props.children;
    if (verdict) return <StaleChunkCard verdict={verdict} error={error} onClose={this.props.onClose} />;
    return (
      <div className="m-2 rounded-lg border border-red-800 bg-red-950/40 p-4 text-sm" role="alert">
        <p className="mb-2 font-semibold text-red-300">This part of the page crashed</p>
        <p className="mb-3 text-slate-300">It was sent to the Problems log.</p>
        <pre className="mb-3 max-h-40 overflow-auto whitespace-pre-wrap text-xs text-red-200">{error.message}</pre>
        <button className="btn" onClick={() => location.reload()}>
          Reload
        </button>
        <CloseBtn onClose={this.props.onClose} />
      </div>
    );
  }
}
