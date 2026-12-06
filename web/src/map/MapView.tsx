// The HiveMind map: a living graph (force-graph on a canvas) of chats, models, tools, files, projects, workflows and
// skills — for the whole HiveMind (Map tab) or for one chat (Map button in a chat). Hover a bubble: what it is and
// what it did. Click: open it. Left: a tree of everything; top: filters, search and numbers. Refreshes by itself.
import { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph from 'force-graph';

type Kind = 'core' | 'hub' | 'chat' | 'model' | 'tool' | 'project' | 'file' | 'workflow' | 'skill' | 'picture' | 'decision' | 'helper';
interface MapNode {
  id: string;
  label: string;
  kind: Kind;
  size: number;
  info: string;
  link?: string;
  lock?: 'locked' | 'unlocked';
  x?: number;
  y?: number;
}
interface MapLink {
  source: string | MapNode;
  target: string | MapNode;
  weight: number;
}
interface TreeItem {
  label: string;
  nodeId?: string;
  link?: string;
  children?: TreeItem[];
}
interface HiveMapData {
  title: string;
  unlocked: boolean;
  nodes: MapNode[];
  links: MapLink[];
  tree: TreeItem[];
  stats: { label: string; value: number }[];
}

/** The colour theme: one glowing colour per kind (unlocked chats are pink, locked ones teal). */
const COLORS: Record<Kind | 'unlocked', string> = {
  core: '#7dd3fc',
  hub: '#a78bfa',
  chat: '#2dd4bf',
  unlocked: '#f472b6',
  model: '#60a5fa',
  decision: '#fbbf24',
  helper: '#34d399',
  tool: '#22d3ee',
  project: '#fb923c',
  file: '#fdba74',
  workflow: '#c084fc',
  skill: '#e879f9',
  picture: '#f9a8d4',
};
const LEGEND: { key: Kind | 'unlocked'; label: string }[] = [
  { key: 'chat', label: 'Locked chats' },
  { key: 'unlocked', label: 'Unlocked chats' },
  { key: 'model', label: 'Models' },
  { key: 'decision', label: 'Decision (Jev)' },
  { key: 'helper', label: 'Checkers' },
  { key: 'tool', label: 'Tools' },
  { key: 'project', label: 'Projects' },
  { key: 'file', label: 'Files' },
  { key: 'workflow', label: 'Workflows' },
  { key: 'skill', label: 'Skills' },
  { key: 'picture', label: 'Pictures' },
];
const colorOf = (n: MapNode) => (n.kind === 'chat' && n.lock === 'unlocked' ? COLORS.unlocked : COLORS[n.kind]);
const legendKey = (n: MapNode): Kind | 'unlocked' => (n.kind === 'chat' && n.lock === 'unlocked' ? 'unlocked' : n.kind);
const idOf = (v: string | MapNode) => (typeof v === 'string' ? v : v.id);
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

function open(link?: string) {
  if (!link) return;
  if (link.startsWith('/api/')) window.open(link, '_blank', 'noopener');
  else window.location.assign(link);
}

export function MapView({ chatId, onClose }: { chatId?: string; onClose?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const graph = useRef<InstanceType<typeof ForceGraph> | null>(null);
  const [data, setData] = useState<HiveMapData | null>(null);
  const [error, setError] = useState('');
  const [hover, setHover] = useState<{ node: MapNode; x: number; y: number } | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [lockView, setLockView] = useState<'all' | 'locked' | 'unlocked'>('all');
  const [search, setSearch] = useState('');
  const [treeOpen, setTreeOpen] = useState(true);
  const focus = useRef<string | null>(null);
  const hoverId = useRef<string | null>(null);
  const neighboursRef = useRef(new Map<string, Set<string>>());
  const searchRef = useRef('');
  searchRef.current = search.trim().toLowerCase();

  // Load, and refresh every 20 s so the map stays in step with what HiveMind does.
  useEffect(() => {
    let stop = false;
    const load = () =>
      fetch(chatId ? `/api/chats/${chatId}/map` : '/api/map')
        .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`))))
        .then((d: HiveMapData) => !stop && setData(d))
        .catch((e: Error) => !stop && setError(e.message));
    void load();
    const t = setInterval(load, 20_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [chatId]);

  // What is shown after the filters (kinds, locked/unlocked).
  const shown = useMemo(() => {
    if (!data) return null;
    const keep = data.nodes.filter((n) => !hidden.has(legendKey(n)) && (lockView === 'all' || !n.lock || n.lock === lockView || n.kind === 'core'));
    const ids = new Set(keep.map((n) => n.id));
    return { nodes: keep, links: data.links.filter((l) => ids.has(idOf(l.source)) && ids.has(idOf(l.target))) };
  }, [data, hidden, lockView]);

  useEffect(() => {
    const m = new Map<string, Set<string>>();
    for (const l of shown?.links ?? []) {
      const a = idOf(l.source);
      const b = idOf(l.target);
      (m.get(a) ?? m.set(a, new Set()).get(a)!).add(b);
      (m.get(b) ?? m.set(b, new Set()).get(b)!).add(a);
    }
    neighboursRef.current = m;
  }, [shown]);

  // The graph itself: made once, fed new data when it changes (positions are kept by id).
  useEffect(() => {
    if (!box.current || !shown) return;
    const lit = (l: MapLink) => !!hoverId.current && (idOf(l.source) === hoverId.current || idOf(l.target) === hoverId.current);
    if (!graph.current) {
      const g = new ForceGraph(box.current)
        .backgroundColor('rgba(0,0,0,0)')
        .nodeId('id')
        .nodeRelSize(1)
        .nodeVal((n) => (n as MapNode).size)
        .linkColor((l) => `${colorOf((l as MapLink).source as MapNode)}${lit(l as MapLink) ? 'cc' : '30'}`)
        .linkWidth((l) => Math.min(3, 0.4 + Math.log2(1 + (l as MapLink).weight) * 0.5))
        .linkDirectionalParticles((l) => (lit(l as MapLink) ? 3 : 0))
        .linkDirectionalParticleWidth(2)
        .linkDirectionalParticleColor((l) => colorOf((l as MapLink).source as MapNode))
        .d3VelocityDecay(0.25)
        .cooldownTime(8000)
        .nodeCanvasObject((obj, ctx, scale) => {
          const n = obj as MapNode;
          if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
          const c = colorOf(n);
          const r = Math.sqrt(Math.max(1, Number(n.size) || 1)) * 2.2;
          const hov = hoverId.current;
          const dim = (hov && hov !== n.id && !neighboursRef.current.get(hov)?.has(n.id)) || (searchRef.current && !n.label.toLowerCase().includes(searchRef.current));
          ctx.globalAlpha = dim ? 0.15 : 1;
          const halo = r * (n.kind === 'core' ? 4 : 2.6);
          const glow = ctx.createRadialGradient(n.x!, n.y!, r * 0.2, n.x!, n.y!, halo);
          glow.addColorStop(0, `${c}aa`);
          glow.addColorStop(1, `${c}00`);
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(n.x!, n.y!, halo, 0, 2 * Math.PI);
          ctx.fill();
          ctx.fillStyle = n.kind === 'core' || n.kind === 'hub' ? '#0b1020' : c;
          ctx.beginPath();
          ctx.arc(n.x!, n.y!, r, 0, 2 * Math.PI);
          ctx.fill();
          if (n.kind === 'core' || n.kind === 'hub' || focus.current === n.id) {
            ctx.strokeStyle = c;
            ctx.lineWidth = n.kind === 'core' ? 2.5 : 1.6;
            ctx.stroke();
            if (n.kind === 'core') {
              ctx.beginPath();
              ctx.arc(n.x!, n.y!, r * 1.6, 0, 2 * Math.PI);
              ctx.lineWidth = 0.8;
              ctx.strokeStyle = `${c}66`;
              ctx.stroke();
            }
          }
          const big = n.kind === 'core' || n.kind === 'hub' || n.size >= 14;
          if (big || scale > 2.2 || hov === n.id || (hov && neighboursRef.current.get(hov)?.has(n.id))) {
            const fs = Math.max(2.5, (n.kind === 'core' ? 13 : n.kind === 'hub' ? 10 : 8) / Math.sqrt(scale));
            ctx.font = `${n.kind === 'core' || n.kind === 'hub' ? '600 ' : ''}${fs}px ${MONO}`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'top';
            const text = n.label.length > 34 ? `${n.label.slice(0, 32)}…` : n.label;
            ctx.fillStyle = n.kind === 'core' || n.kind === 'hub' ? c : '#cbd5e1';
            ctx.fillText(n.kind === 'hub' || n.kind === 'core' ? text.toUpperCase() : text, n.x!, n.y! + r + 2);
          }
          ctx.globalAlpha = 1;
        })
        .nodePointerAreaPaint((obj, color, ctx) => {
          const n = obj as MapNode;
          if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(n.x!, n.y!, Math.sqrt(Math.max(1, n.size)) * 2.6, 0, 2 * Math.PI);
          ctx.fill();
        })
        .onNodeHover((obj) => {
          const n = obj as MapNode | null;
          hoverId.current = n?.id ?? null;
          if (box.current) box.current.style.cursor = n?.link ? 'pointer' : n ? 'help' : 'grab';
          if (!n) setHover(null);
        })
        .onNodeClick((obj) => open((obj as MapNode).link))
        .onBackgroundClick(() => (focus.current = null));
      (g.d3Force('charge') as unknown as { strength: (v: number) => void; distanceMax: (v: number) => void } | undefined)?.strength(-40);
      (g.d3Force('charge') as unknown as { distanceMax?: (v: number) => void } | undefined)?.distanceMax?.(260);
      let fitted = false;
      g.onEngineStop(() => {
        if (!fitted) g.zoomToFit(700, 70);
        fitted = true;
      });
      graph.current = g;
      const el = box.current;
      g.width(el.clientWidth).height(el.clientHeight);
      new ResizeObserver(() => g.width(el.clientWidth).height(el.clientHeight)).observe(el);
    }
    const old = new Map((graph.current.graphData().nodes as MapNode[]).map((n) => [n.id, n]));
    graph.current.graphData({
      nodes: shown.nodes.map((n) => ({ ...n, ...(old.get(n.id)?.x !== undefined && { x: old.get(n.id)!.x, y: old.get(n.id)!.y }) })),
      links: shown.links.map((l) => ({ ...l, source: idOf(l.source), target: idOf(l.target) })),
    });
  }, [shown]);

  // The tooltip follows the mouse over a bubble.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const move = (e: MouseEvent) => {
      const id = hoverId.current;
      const n = id ? data?.nodes.find((x) => x.id === id) : undefined;
      setHover(n ? { node: n, x: e.clientX, y: e.clientY } : null);
    };
    el.addEventListener('mousemove', move);
    return () => el.removeEventListener('mousemove', move);
  }, [data]);

  useEffect(() => () => void graph.current?._destructor(), []);

  const centerOn = (id?: string, link?: string) => {
    const n = id ? (graph.current?.graphData().nodes as MapNode[] | undefined)?.find((x) => x.id === id) : undefined;
    if (n && n.x !== undefined && graph.current) {
      focus.current = n.id;
      graph.current.centerAt(n.x, n.y, 700);
      graph.current.zoom(4, 700);
    } else if (link) open(link);
  };

  return (
    <div className="relative h-full w-full overflow-hidden text-slate-200" style={{ background: 'radial-gradient(ellipse at 50% 45%, #0f1a33 0%, #070b16 55%, #04060c 100%)' }}>
      <div ref={box} className="absolute inset-0" />
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-wrap items-center gap-3 px-4 py-3" style={{ fontFamily: MONO }}>
        <span className="text-sm font-semibold tracking-[0.2em] text-sky-300">◆ {(data?.title ?? (chatId ? 'CHAT' : 'HIVEMIND')).toUpperCase().slice(0, 40)} · MAP</span>
        {data?.unlocked && <div className="pointer-events-auto flex overflow-hidden rounded-md border border-sky-900/70 text-xs">
          {(['all', 'locked', 'unlocked'] as const).map((v) => (
            <button key={v} onClick={() => setLockView(v)} className={`px-2.5 py-1 uppercase tracking-wider ${lockView === v ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'}`}>
              {v}
            </button>
          ))}
        </div>}
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search the map…" className="pointer-events-auto w-44 rounded-md border border-sky-900/70 bg-black/30 px-2 py-1 text-xs text-slate-200 placeholder-slate-500 outline-none focus:border-sky-500" />
        <div className="ml-auto flex flex-wrap gap-3 text-[11px] text-slate-400">
          {data?.stats.map((s) => (
            <span key={s.label}>
              <span className="text-slate-100">{s.value.toLocaleString('en')}</span> {s.label}
            </span>
          ))}
        </div>
        {onClose && (
          <button onClick={onClose} className="pointer-events-auto rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300 hover:border-sky-500 hover:text-sky-200" title="Close the map">
            ✕
          </button>
        )}
      </div>
      <div className="absolute bottom-3 left-3 z-10 flex max-w-[70%] flex-wrap gap-1.5 text-[11px]">
        {LEGEND.filter((l) => data?.nodes.some((n) => legendKey(n) === l.key)).map((l) => (
          <button
            key={l.key}
            onClick={() => setHidden((h) => (h.has(l.key) ? new Set([...h].filter((x) => x !== l.key)) : new Set([...h, l.key])))}
            className={`flex items-center gap-1.5 rounded-full border border-white/10 bg-black/40 px-2 py-0.5 ${hidden.has(l.key) ? 'opacity-35' : ''}`}
            title={hidden.has(l.key) ? 'Show' : 'Hide'}
          >
            <span className="h-2 w-2 rounded-full" style={{ background: COLORS[l.key], boxShadow: `0 0 6px ${COLORS[l.key]}` }} />
            {l.label}
          </button>
        ))}
      </div>
      <div className="pointer-events-none absolute bottom-3 right-3 z-10 text-[10px] uppercase tracking-widest text-slate-500" style={{ fontFamily: MONO }}>
        drag · scroll to zoom · hover = what it is · click = open
      </div>
      <div className={`absolute bottom-12 left-3 top-14 z-10 flex flex-col rounded-lg border border-sky-900/50 bg-[#060a14]/85 backdrop-blur ${treeOpen ? 'w-64' : 'w-auto self-start'}`} style={treeOpen ? undefined : { bottom: 'auto' }}>
        <button onClick={() => setTreeOpen((v) => !v)} className="flex items-center gap-2 px-3 py-2 text-left text-[11px] uppercase tracking-widest text-sky-300">
          {treeOpen ? '▾' : '▸'} Tree
        </button>
        {treeOpen && (
          <div className="min-h-0 flex-1 overflow-auto px-1 pb-2 text-xs" style={{ fontFamily: MONO }}>
            {data?.tree.map((t) => <TreeRow key={t.label} item={t} depth={0} onPick={centerOn} />)}
          </div>
        )}
      </div>
      {!data && !error && <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">Drawing the map…</div>}
      {error && <div className="absolute inset-0 flex items-center justify-center text-sm text-red-300">Could not load the map: {error}</div>}
      {hover && (
        <div className="pointer-events-none fixed z-50 max-w-sm rounded-lg border bg-[#0a1020]/95 px-3 py-2 text-xs shadow-2xl backdrop-blur" style={{ left: Math.min(hover.x + 14, window.innerWidth - 390), top: Math.min(hover.y + 14, window.innerHeight - 140), borderColor: `${colorOf(hover.node)}88` }}>
          <div className="mb-1 flex items-center gap-2 font-semibold" style={{ color: colorOf(hover.node) }}>
            <span className="h-2 w-2 rounded-full" style={{ background: colorOf(hover.node), boxShadow: `0 0 6px ${colorOf(hover.node)}` }} />
            {hover.node.label}
            <span className="ml-auto text-[10px] uppercase tracking-wider text-slate-500">{hover.node.kind === 'chat' ? `${hover.node.lock} chat` : hover.node.kind}</span>
          </div>
          <div className="leading-relaxed text-slate-300">{hover.node.info}</div>
          {hover.node.link && <div className="mt-1 text-[10px] text-sky-400">Click to open</div>}
        </div>
      )}
    </div>
  );
}

function TreeRow({ item, depth, onPick }: { item: TreeItem; depth: number; onPick: (id?: string, link?: string) => void }) {
  const [open, setOpen] = useState(depth === 0);
  const kids = item.children ?? [];
  return (
    <div>
      <div className="flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-slate-300 hover:bg-sky-500/10 hover:text-sky-200" style={{ paddingLeft: 4 + depth * 12 }}>
        <span className="w-3 shrink-0 text-slate-500" onClick={() => setOpen((v) => !v)}>
          {kids.length ? (open ? '▾' : '▸') : '·'}
        </span>
        <span className="truncate" title={item.label} onClick={() => (kids.length && !item.nodeId ? setOpen((v) => !v) : onPick(item.nodeId, item.link))}>
          {kids.length ? '📁 ' : ''}
          {item.label}
        </span>
      </div>
      {open && kids.map((k, i) => <TreeRow key={`${k.label}-${i}`} item={k} depth={depth + 1} onPick={onPick} />)}
    </div>
  );
}
