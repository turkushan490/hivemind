import { Component, StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { SharePage } from './pages/SharePage';
import { reportProblem, toast } from './notify';
import { StaleChunkCard } from './components/ChunkBoundary';
import { handleStaleChunk, isStaleChunk, watchBusy, type ChunkVerdict } from './staleChunk';
import './app.css';
import { applyLook } from './look';

// R198: Look and motion (index.html already did this before the first paint; this covers pages served without it).
applyLook();
// R198: a picture that has loaded (or failed) is marked, so its tile stops the shimmer and pops in (New look CSS).
for (const kind of ['load', 'error'])
  document.addEventListener(
    kind,
    (e) => {
      if (e.target instanceof HTMLImageElement) e.target.dataset.loaded = '1';
    },
    true,
  );

// R219: knows when a recording or an upload runs, so a reload after an update never cuts one off.
watchBusy();

// Harmless browser notices that are not errors (the canvas resizing itself).
const NOISE = /ResizeObserver loop/;

// Anything that breaks in the browser is shown and sent to the Problems log.
window.addEventListener('error', (e) => {
  if (NOISE.test(e.message)) return;
  reportProblem(`Page error: ${e.message}`, e.error?.stack);
  toast(`Page error: ${e.message}`);
});
window.addEventListener('unhandledrejection', (e) => {
  const err = e.reason as Error | undefined;
  if ((err as { status?: number })?.status !== undefined) return; // API errors already showed a toast
  // R219: an old page file gone after an update: reload once (or say why not) instead of a red "Page error".
  const v = handleStaleChunk(err);
  if (v) {
    if (v !== 'reload') toast(v === 'busy' ? 'HiveMind was updated: reload the page when you are done.' : 'A part of the page could not be loaded after an update. Reload the page.');
    return;
  }
  reportProblem(`Page error: ${err?.message ?? String(e.reason)}`, err?.stack);
  toast(`Page error: ${err?.message ?? String(e.reason)}`);
});

/** Shows a readable crash screen instead of a blank page when a component crashes. */
class CrashScreen extends Component<{ children: ReactNode }, { error?: Error; verdict?: ChunkVerdict }> {
  state: { error?: Error; verdict?: ChunkVerdict } = {};
  static getDerivedStateFromError(error: Error) {
    return { error, verdict: handleStaleChunk(error) };
  }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    // R219: a stale page part is logged by handleStaleChunk (a notice when it reloads, a problem when that did not help).
    if (!isStaleChunk(error)) reportProblem(`Page crashed: ${error.message}`, `${error.stack}\n${info.componentStack ?? ''}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    if (this.state.verdict)
      return (
        <div className="mx-auto mt-20 max-w-xl">
          <StaleChunkCard verdict={this.state.verdict} error={this.state.error} />
        </div>
      );
    return (
      <div className="mx-auto mt-20 max-w-xl rounded-lg border border-red-800 bg-red-950/40 p-6">
        <h1 className="mb-2 text-lg font-semibold text-red-300">Something crashed in the page</h1>
        <p className="mb-3 text-sm text-slate-300">It was sent to the Problems log. Reload to continue.</p>
        <pre className="mb-4 max-h-60 overflow-auto whitespace-pre-wrap text-xs text-red-200">{this.state.error.stack ?? this.state.error.message}</pre>
        <button className="btn" onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}

// A shared chat link (/share/<token>) is its own page: no login, nothing else of HiveMind.
const shareToken = location.pathname.match(/^\/share\/([A-Za-z0-9_-]+)\/?$/)?.[1];

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <CrashScreen>{shareToken ? <SharePage token={shareToken} /> : <App />}</CrashScreen>
  </StrictMode>,
);

// Installable app (PWA): the service worker only shows an offline page when the server can't be reached.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
