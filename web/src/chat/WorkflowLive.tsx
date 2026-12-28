// R197: a small live picture of a workflow inside the answer. The blocks as cards in their real order with lines between
// them; the running one glows (the canvas aura), light runs along the line to the next, finished ones are ticked with
// their time, errors red, the For each counter ("3 of 5"), and under it the current step in words plus the last lines
// being written. Tap a block: what went in and what came out. After the run it folds to one line; "Replay" plays the
// run again from the server (also after a reload and in HiveBot chats). No React Flow: plain HTML, vertical on a phone.
import type { CanvasGraph, ChatEvent, NodeType } from '@hivemind/shared';
import { fmtDuration } from '@hivemind/shared';
import { useEffect, useMemo, useState } from 'react';
import { NODE_META } from '../canvas/meta';
import { Aura, Burst, WritingTail } from '../canvas/NodeFx';
import { endedRuns } from './live';
import { IDLE, STATE_COLOR, useRun, type NodeState, type NodeView } from '../run/state';

export type WorkflowEv = Extract<ChatEvent, { type: 'workflow' }>;

export interface LiveBlock {
  id: string;
  label: string;
  type: NodeType;
  model?: string;
  state: NodeState;
  ms?: number;
  note?: string;
  error?: string;
  text: string;
  /** The ids of the blocks wired into it. */
  from: string[];
}

export interface LiveModel {
  blocks: LiveBlock[];
  /** The block that works now (or waits), if any. */
  current?: LiveBlock;
  /** The For each counter: item i of n (with the item's name). */
  loop?: { i: number; n: number; item?: string };
  done: number;
  failed: number;
}

const WORKING = new Set<NodeState>(['loading', 'thinking', 'streaming']);

/** The blocks in the order they run (wires first, then the order on the canvas), with their live state. */
export function liveModel(graph: CanvasGraph, views: Record<string, NodeView>, now = Date.now()): LiveModel {
  const ids = graph.nodes.map((n) => n.id);
  const indeg = new Map(ids.map((id) => [id, 0]));
  for (const e of graph.edges) if (indeg.has(e.target) && indeg.has(e.source)) indeg.set(e.target, indeg.get(e.target)! + 1);
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const e of graph.edges)
      if (e.source === id && indeg.has(e.target)) {
        indeg.set(e.target, indeg.get(e.target)! - 1);
        if (indeg.get(e.target) === 0) queue.push(e.target);
      }
  }
  for (const id of ids) if (!order.includes(id)) order.push(id);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const blocks: LiveBlock[] = order.map((id) => {
    const n = byId.get(id)!;
    const v = views[id] ?? IDLE;
    const ms = v.elapsedMs ?? (v.startedAt && WORKING.has(v.state) ? now - v.startedAt : undefined);
    return {
      id,
      label: n.label || NODE_META[n.type]?.title || n.type,
      type: n.type,
      ...(n.config?.model?.model && { model: n.config.model.model }),
      state: v.state,
      ...(ms !== undefined && { ms }),
      ...(v.note && { note: v.note }),
      ...(v.error && { error: v.error }),
      text: v.text,
      from: graph.edges.filter((e) => e.target === id).map((e) => e.source),
    };
  });
  // The block that really works: a For each "works" the whole time its inner blocks do, so those come first.
  const current = blocks.find((b) => WORKING.has(b.state) && b.type !== 'foreach') ?? blocks.find((b) => WORKING.has(b.state)) ?? blocks.find((b) => b.state === 'queued' && b.note);
  let loop: LiveModel['loop'];
  for (const b of blocks) {
    const m = b.type === 'foreach' && b.note ? /Item (\d+) of (\d+)(?::\s*(.+))?/.exec(b.note) : null;
    if (m) loop = { i: Number(m[1]), n: Number(m[2]), ...(m[3] && { item: m[3].slice(0, 60) }) };
  }
  return { blocks, ...(current && { current }), ...(loop && { loop }), done: blocks.filter((b) => b.state === 'done').length, failed: blocks.filter((b) => b.state === 'error').length };
}

/** The step that runs now, in words: "Writing Index page with qwen3", "Using a tool: web search". */
export function stepWords(b: LiveBlock): string {
  if (b.note && /^(Using|Tool|Searching|Reading|Writing|Calling)\b/i.test(b.note)) return `${b.label}: ${b.note}`;
  const who = b.model ? ` with ${b.model}` : '';
  const what =
    b.state === 'loading'
      ? `Loading${b.model ? ` ${b.model}` : ''} for ${b.label}`
      : b.state === 'thinking'
        ? `Thinking about ${b.label}${who}`
        : b.state === 'streaming'
          ? `Writing ${b.label}${who}`
          : b.state === 'queued'
            ? `${b.label} waits`
            : b.label;
  return b.note ? `${what} · ${b.note}` : what;
}

const MARK: Partial<Record<NodeState, string>> = { done: '✓', error: '✕', skipped: '–', queued: '…' };

/** Moving light and the motion switches; the picture itself works without any of it. */
const STYLE = `
@keyframes hm-wfl-beam { from { transform: translateX(-100%); } to { transform: translateX(260%); } }
@keyframes hm-wfl-beam-v { from { transform: translateY(-100%); } to { transform: translateY(260%); } }
.hm-wfl-line { position: relative; overflow: hidden; flex: none; align-self: center; width: 2px; height: 14px; background: #30363d; }
.hm-wfl-beam { position: absolute; left: 0; top: 0; width: 100%; height: 60%; background: linear-gradient(180deg, transparent, var(--wfl-c, #22d3ee), transparent); animation: hm-wfl-beam-v 1.1s linear infinite; }
@media (min-width: 640px) {
  .hm-wfl-line { width: 18px; height: 2px; }
  .hm-wfl-beam { height: 100%; width: 60%; background: linear-gradient(90deg, transparent, var(--wfl-c, #22d3ee), transparent); animation-name: hm-wfl-beam; }
}
@media (prefers-reduced-motion: reduce) { .hm-wfl *, .hm-wfl *::before { animation: none !important; transition: none !important; } }
html[data-motion="off"] .hm-wfl *, html[data-motion="off"] .hm-wfl *::before { animation: none !important; transition: none !important; }
`;

/** The picture alone (no fetching): blocks, lines, the step in words, the open block. Pure, so it renders in tests. */
export function WorkflowPicture({ model, picked, onPick, live, question }: { model: LiveModel; picked?: string; onPick?: (id: string) => void; live?: boolean; question?: string }) {
  const open = model.blocks.find((b) => b.id === picked);
  const inputOf = (b: LiveBlock) =>
    b.type === 'input'
      ? (question ?? '')
      : b.from
          .map((id) => model.blocks.find((x) => x.id === id))
          .filter((x): x is LiveBlock => !!x && !!x.text)
          .map((x) => (b.from.length > 1 ? `${x.label}:\n${x.text}` : x.text))
          .join('\n\n');
  return (
    <div className="hm-wfl space-y-1.5" data-testid="workflow-live">
      <style>{STYLE}</style>
      <ol className="flex flex-col items-stretch sm:flex-row sm:flex-wrap sm:items-center" aria-label="The blocks of the workflow">
        {model.blocks.map((b, i) => {
          const next = model.blocks[i + 1];
          const color = NODE_META[b.type]?.color ?? '#6e7681';
          const working = WORKING.has(b.state);
          return (
            <li key={b.id} className="flex flex-col items-stretch sm:flex-row sm:items-center" data-state={b.state}>
              <button
                type="button"
                onClick={() => onPick?.(b.id)}
                aria-pressed={picked === b.id}
                title={`${b.label} (${b.state})${b.error ? `\n${b.error}` : ''}`}
                className={`relative min-w-0 rounded-lg border bg-[#0d1117] px-2 py-1 text-left text-[11px] sm:max-w-[11rem] ${picked === b.id ? 'ring-1 ring-indigo-400' : ''} ${b.state === 'skipped' ? 'opacity-40' : ''}`}
                style={{ borderColor: b.state === 'idle' ? '#30363d' : STATE_COLOR[b.state] }}
              >
                {live && working && <Aura state={b.state} />}
                {/* The light stays around the block: the words inside keep a dark ground. */}
                {live && working && <span className="absolute inset-px rounded-[7px] bg-[#0d1117]" aria-hidden />}
                {live && <Burst state={b.state} />}
                <span className="relative flex min-w-0 items-center gap-1">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: color }} aria-hidden />
                  <span className={`min-w-0 flex-1 truncate ${b.state === 'error' ? 'text-red-300' : 'text-slate-200'}`}>{b.label}</span>
                  {MARK[b.state] && (
                    <span className={b.state === 'done' ? 'text-emerald-300' : b.state === 'error' ? 'text-red-300' : 'text-slate-500'} role="img" aria-label={b.state}>
                      {MARK[b.state]}
                    </span>
                  )}
                </span>
                {(b.ms !== undefined || (b.type === 'foreach' && model.loop)) && (
                  <span className="relative block truncate tabular-nums text-[10px] text-slate-400">
                    {b.type === 'foreach' && model.loop ? `${model.loop.i} of ${model.loop.n}${b.ms !== undefined ? ' · ' : ''}` : ''}
                    {b.ms !== undefined ? fmtDuration(b.ms) : ''}
                  </span>
                )}
              </button>
              {next && (
                <span className="hm-wfl-line" aria-hidden style={{ ...(b.state === 'done' && { background: '#34d39955' }), ['--wfl-c' as string]: STATE_COLOR[next.state] }}>
                  {live && b.state === 'done' && WORKING.has(next.state) && <span className="hm-wfl-beam" />}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {model.loop && (
        <div className="text-[11px] text-sky-300" data-testid="workflow-loop">
          ↻ Item {model.loop.i} of {model.loop.n}
          {model.loop.item ? `: ${model.loop.item}` : ''}
        </div>
      )}
      {live && model.current && (
        <div className="min-w-0 space-y-0.5 text-[11px]" data-testid="workflow-now">
          <div className="break-words text-slate-200">
            <span className="font-medium text-emerald-300">now: </span>
            {stepWords(model.current)}
          </div>
          {model.current.text && <WritingTail text={model.current.text} />}
        </div>
      )}
      {open && (
        <div className="space-y-1 rounded-md border border-[#30363d] bg-[#0d1117] p-2 text-[11px]" data-testid="workflow-block">
          <div className="font-medium text-slate-200">{open.label}</div>
          {open.type !== 'input' && (
            <details>
              <summary className="cursor-pointer text-slate-400">What went in</summary>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-slate-400">{inputOf(open).slice(-4000) || '(nothing yet)'}</pre>
            </details>
          )}
          <div className="text-slate-400">{open.type === 'input' ? 'The question' : 'What came out'}</div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-slate-300">{(open.type === 'input' ? inputOf(open) : open.error ? `✕ ${open.error}` : open.text).slice(-6000) || '(nothing yet)'}</pre>
        </div>
      )}
    </div>
  );
}

/** Opens the saved workflow on the Workflow tab. */
export function openOnCanvas(canvasId: string) {
  window.dispatchEvent(new CustomEvent('hm:open-tab', { detail: 'canvas' }));
  setTimeout(() => window.dispatchEvent(new CustomEvent('hm:open-workflow', { detail: canvasId })), 0);
}

/** One workflow run in a chat answer: live while it runs, one line with Replay afterwards. */
export function WorkflowLive({ ev, own }: { ev: WorkflowEv; own?: boolean }) {
  const going = ev.status === 'running';
  const [open, setOpen] = useState(going);
  const [replay, setReplay] = useState(0);
  const run = useRun(undefined, true);
  const [graph, setGraph] = useState<CanvasGraph | null>(null);
  const [picked, setPicked] = useState<string>();
  const [stopping, setStopping] = useState(false);
  // Follows the run only while open (the server sends what happened so far, then the live events).
  useEffect(() => {
    if (!open || !ev.runId) return;
    setGraph(null);
    run.follow(ev.runId, setGraph);
    return () => run.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ev.runId, replay]);
  const ended = !!run.final || !going;
  // R297: the live box says a running workflow is a sign of life, until its card saw it end.
  if (run.final && ev.runId) endedRuns.add(ev.runId);
  // A run that ends while it is shown folds to its one line a moment later.
  useEffect(() => {
    if (!run.final || !going) return;
    const t = setTimeout(() => setOpen(false), 2500);
    return () => clearTimeout(t);
  }, [run.final, going]);
  const model = useMemo(() => (graph ? liveModel(graph, run.views) : undefined), [graph, run.views]);
  const status = run.final?.status ?? ev.status;
  const failed = status === 'error' || status === 'failed' || status === 'cancelled';
  const total = model ? `${model.done} of ${model.blocks.length} blocks` : '';
  return (
    <div className="min-w-0 rounded-md border border-[#30363d] bg-[#0d1117]/60 p-1.5 text-xs" data-testid="workflow-card">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className={failed ? 'text-red-300' : ended ? 'text-emerald-300' : 'animate-pulse motion-reduce:animate-none'} aria-hidden>
          {failed ? '✕' : ended ? '✓' : '⚙️'}
        </span>
        <span className="min-w-0 flex-1 truncate text-slate-200" title={ev.name}>
          {ev.name}
        </span>
        {total && <span className="shrink-0 text-[10px] text-slate-500">{total}</span>}
        {ev.runId && (
          <button
            type="button"
            className="shrink-0 rounded px-1 text-[11px] text-indigo-300 hover:bg-[#21262d]"
            aria-expanded={open}
            onClick={() => {
              if (!open && ended) setReplay((n) => n + 1);
              setOpen(!open);
            }}
          >
            {open ? '▾ Fold' : ended ? '▸ Replay' : '▸ Show'}
          </button>
        )}
        {own && ev.canvasId && (
          <button type="button" className="shrink-0 rounded px-1 text-[11px] text-indigo-300 hover:bg-[#21262d]" onClick={() => openOnCanvas(ev.canvasId!)}>
            Open on canvas
          </button>
        )}
        {own && open && !run.final && going && ev.runId && (
          <button
            type="button"
            disabled={stopping}
            className="shrink-0 rounded border border-red-800 px-1 text-[11px] text-red-200 hover:bg-red-900/40 disabled:opacity-50"
            onClick={() => {
              setStopping(true);
              void run.cancel();
            }}
          >
            ■ Stop
          </button>
        )}
      </div>
      {open && model && (
        <div className="mt-1.5">
          <WorkflowPicture model={model} picked={picked} onPick={(id) => setPicked(picked === id ? undefined : id)} live={!run.final} />
        </div>
      )}
      {open && !model && ev.runId && <div className="mt-1 text-[11px] text-slate-500">Loading the run…</div>}
      {!open && run.final?.text && <div className="mt-0.5 line-clamp-2 break-words text-[11px] text-slate-400">{run.final.text.slice(0, 300)}</div>}
    </div>
  );
}

/** The newest card of every workflow run in a turn's events (a later status replaces the first; ids are kept). */
export function workflowRuns(events: ChatEvent[]): WorkflowEv[] {
  const out = new Map<string, WorkflowEv>();
  for (const e of events) {
    if (e.type !== 'workflow') continue;
    const was = out.get(e.id);
    const runId = e.runId ?? was?.runId;
    const canvasId = e.canvasId ?? was?.canvasId;
    out.set(e.id, { ...e, ...(runId && { runId }), ...(canvasId && { canvasId }) });
  }
  return [...out.values()];
}
