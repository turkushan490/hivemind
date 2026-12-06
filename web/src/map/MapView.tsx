// The HiveMind map: a living graph (force-graph on a canvas) of chats, models, tools, files, projects, workflows and
// skills — for the whole HiveMind (Map tab) or for one chat (Map button in a chat). Hover a bubble: what it is and
// what it did. Click: open it. Left: a tree of everything; top: filters, search and numbers. Refreshes by itself.
import { useEffect, useMemo, useRef, useState } from 'react';
import ForceGraph from 'force-graph';

type Kind = 'core' | 'hub' | 'chat' | 'model' | 'tool' | 'project' | 'file' | 'workflow' | 'skill' | 'picture' | 'decision' | 'helper' | 'memory' | 'agent' | 'conversation' | 'mdfile';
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
  vx?: number;
  vy?: number;
  fx?: number;
  fy?: number;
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
  memory: '#facc15',
  agent: '#4ade80',
  conversation: '#5eead4',
  mdfile: '#cbd5e1',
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
  { key: 'memory', label: 'Memory' },
  { key: 'agent', label: 'Agents' },
  { key: 'conversation', label: 'Conversations' },
  { key: 'mdfile', label: 'MD copies' },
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
  // Click = pick a bubble: it and its connections stay lit, the panel lists them. Click it again = open it.
  const [selected, setSelected] = useState<MapNode | null>(null);
  const selRef = useRef<string | null>(null);
  selRef.current = selected?.id ?? null;
  // New things since the map opened wait behind the Update button.
  const [pending, setPending] = useState<HiveMapData | null>(null);
  const dataRef = useRef<HiveMapData | null>(null);
  // The opening animation: bubbles come out of HiveMind wave by wave (null = all shown).
  const [revealed, setRevealed] = useState<Set<string> | null>(null);
  const introTimer = useRef<number | undefined>(undefined);
  const parentRef = useRef(new Map<string, string>());
  const born = useRef(new Map<string, number>());
  const pulse = useRef(0);
  const settled = useRef(false);
  const focus = useRef<string | null>(null);
  const hoverId = useRef<string | null>(null);
  const neighboursRef = useRef(new Map<string, Set<string>>());
  const searchRef = useRef('');
  const revealedRef = useRef<Set<string> | null>(null);
  searchRef.current = search.trim().toLowerCase();
  revealedRef.current = revealed;

  // Load, and refresh every 20 s so the map stays in step with what HiveMind does.
  useEffect(() => {
    let stop = false;
    dataRef.current = null;
    const load = () =>
      fetch(chatId ? `/api/chats/${chatId}/map` : '/api/map')
        .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`))))
        .then((d: HiveMapData) => {
          if (stop) return;
          if (!dataRef.current) {
            dataRef.current = d;
            startIntro(d);
            setData(d);
          } else {
            const have = new Set(dataRef.current.nodes.map((n) => n.id));
            setPending(d.nodes.some((n) => !have.has(n.id)) ? d : null);
          }
        })
        .catch((e: Error) => !stop && setError(e.message));
    void load();
    const t = setInterval(load, 20_000);
    return () => {
      stop = true;
      clearInterval(t);
      clearInterval(introTimer.current);
    };
  }, [chatId]);

  /** Lets the canvas keep drawing for a while (the animations), then rest again when nothing moves. */
  const animate = (ms: number) => {
    graph.current?.autoPauseRedraw(false);
    window.setTimeout(() => graph.current?.autoPauseRedraw(true), ms);
  };

  // Every time the map opens: a shockwave from HiveMind, then every bubble flies out of the one it hangs on, wave by wave.
  function startIntro(d: HiveMapData) {
    const core = d.nodes.find((n) => n.kind === 'core')?.id ?? d.nodes[0]?.id;
    if (!core) return;
    const adj = new Map<string, string[]>();
    for (const l of d.links) {
      const a = idOf(l.source);
      const b = idOf(l.target);
      (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
      (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
    }
    const order = [core];
    const seen = new Set(order);
    const parent = new Map<string, string>();
    for (let i = 0; i < order.length; i++)
      for (const b of adj.get(order[i]) ?? [])
        if (!seen.has(b)) {
          seen.add(b);
          parent.set(b, order[i]);
          order.push(b);
        }
    for (const n of d.nodes) if (!seen.has(n.id)) (order.push(n.id), parent.set(n.id, core));
    parentRef.current = parent;
    settled.current = false;
    pulse.current = performance.now() + 250;
    setRevealed(new Set([core]));
    clearInterval(introTimer.current);
    const per = Math.max(1, Math.ceil(order.length / 50));
    let i = 1;
    window.setTimeout(() => {
      introTimer.current = window.setInterval(() => {
        i += per;
        if (i >= order.length) {
          clearInterval(introTimer.current);
          setRevealed(null);
        } else setRevealed(new Set(order.slice(0, i)));
      }, 70);
    }, 700);
  }

  const skipIntro = () => {
    clearInterval(introTimer.current);
    setRevealed(null);
  };

  // Update: the new bubbles blink into place from what they connect to.
  const applyUpdate = () => {
    if (!pending || !dataRef.current) return;
    const have = new Set(dataRef.current.nodes.map((n) => n.id));
    for (const l of pending.links) {
      const a = idOf(l.source);
      const b = idOf(l.target);
      if (!have.has(a) && have.has(b)) parentRef.current.set(a, b);
      if (!have.has(b) && have.has(a)) parentRef.current.set(b, a);
    }
    dataRef.current = pending;
    settled.current = false;
    pulse.current = performance.now();
    setData(pending);
    setPending(null);
    animate(3000);
  };

  // What is shown after the filters (kinds, locked/unlocked).
  const shown = useMemo(() => {
    if (!data) return null;
    const keep = data.nodes.filter((n) => (revealed === null || revealed.has(n.id)) && !hidden.has(legendKey(n)) && (lockView === 'all' || !n.lock || n.lock === lockView || n.kind === 'core'));
    const ids = new Set(keep.map((n) => n.id));
    return { nodes: keep, links: data.links.filter((l) => ids.has(idOf(l.source)) && ids.has(idOf(l.target))) };
  }, [data, hidden, lockView, revealed]);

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
    // What is lit: the picked bubble stays lit (with nothing picked, hovering peeks).
    const act = () => selRef.current ?? hoverId.current;
    const lit = (l: MapLink) => !!act() && (idOf(l.source) === act() || idOf(l.target) === act());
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
        .d3VelocityDecay(0.3)
        .cooldownTime(4000)
        .onNodeDragEnd((obj) => {
          // A bubble you drag stays where you put it.
          const n = obj as MapNode;
          n.fx = n.x;
          n.fy = n.y;
        })
        .onRenderFramePre((ctx, scale) => {
          // The shockwave out of HiveMind (opening and Update).
          const age = performance.now() - pulse.current;
          const core = (graph.current?.graphData().nodes as MapNode[] | undefined)?.find((n) => n.kind === 'core');
          if (age < 0 || age > 1800 || !core || !Number.isFinite(core.x)) return;
          const t = age / 1800;
          for (const k of [0, 0.18, 0.36]) {
            const tt = t - k;
            if (tt <= 0) continue;
            ctx.beginPath();
            ctx.arc(core.x!, core.y!, 8 + tt * 420, 0, 2 * Math.PI);
            ctx.strokeStyle = `rgba(125,211,252,${Math.max(0, 0.7 * (1 - tt))})`;
            ctx.lineWidth = (3 * (1 - tt) + 0.5) / Math.sqrt(scale);
            ctx.stroke();
          }
        })
        .nodeCanvasObject((obj, ctx, scale) => {
          const n = obj as MapNode;
          if (!Number.isFinite(n.x) || !Number.isFinite(n.y)) return;
          const c = colorOf(n);
          // A new bubble grows in and flashes a ring.
          const age = performance.now() - (born.current.get(n.id) ?? -1e9);
          const grow = age < 900 ? 0.25 + 0.75 * (1 - (1 - age / 900) ** 3) : 1;
          const r = Math.sqrt(Math.max(1, Number(n.size) || 1)) * 2.2 * grow;
          if (age < 1400) {
            ctx.beginPath();
            ctx.arc(n.x!, n.y!, r * (1 + (age / 1400) * 3), 0, 2 * Math.PI);
            ctx.strokeStyle = `${c}${Math.round(200 * (1 - age / 1400)).toString(16).padStart(2, '0')}`;
            ctx.lineWidth = 1.2 / Math.sqrt(scale);
            ctx.stroke();
          }
          const hov = act();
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
          if (box.current) box.current.style.cursor = n ? 'pointer' : 'grab';
          if (!n) setHover(null);
        })
        .onNodeClick((obj) => {
          const n = obj as MapNode;
          // First click: pick it (it and its connections stay lit). Click the picked one again: open it.
          if (selRef.current === n.id) return open(n.link);
          focus.current = n.id;
          setSelected(dataRef.current?.nodes.find((x) => x.id === n.id) ?? n);
        })
        .onBackgroundClick(() => {
          focus.current = null;
          setSelected(null);
        });
      (g.d3Force('charge') as unknown as { strength: (v: number) => void; distanceMax: (v: number) => void } | undefined)?.strength(-40);
      (g.d3Force('charge') as unknown as { distanceMax?: (v: number) => void } | undefined)?.distanceMax?.(260);
      // When it has settled, everything is pinned: the map never moves by itself, only when you drag.
      g.onEngineStop(() => {
        if (revealedRef.current !== null) return;
        for (const n of g.graphData().nodes as MapNode[]) {
          n.fx = n.x;
          n.fy = n.y;
        }
        if (!settled.current) g.zoomToFit(900, 70);
        settled.current = true;
      });
      graph.current = g;
      const el = box.current;
      g.width(el.clientWidth).height(el.clientHeight);
      new ResizeObserver(() => g.width(el.clientWidth).height(el.clientHeight)).observe(el);
    }
    const old = new Map((graph.current.graphData().nodes as MapNode[]).map((n) => [n.id, n]));
    const now = performance.now();
    const coreOld = [...old.values()].find((n) => n.kind === 'core');
    let fresh = false;
    graph.current.graphData({
      nodes: shown.nodes.map((n) => {
        const o = old.get(n.id);
        if (o?.x !== undefined) return { ...n, x: o.x, y: o.y, vx: o.vx, vy: o.vy, fx: o.fx, fy: o.fy };
        // New: it starts on the bubble it hangs on and is pushed out from there.
        fresh = true;
        born.current.set(n.id, now);
        const p = old.get(parentRef.current.get(n.id) ?? '') ?? coreOld;
        const a = Math.random() * 2 * Math.PI;
        return { ...n, ...(p?.x !== undefined && { x: p.x + Math.cos(a) * 3, y: p.y! + Math.sin(a) * 3, vx: Math.cos(a) * 6, vy: Math.sin(a) * 6 }) };
      }),
      links: shown.links.map((l) => ({ ...l, source: idOf(l.source), target: idOf(l.target) })),
    });
    if (fresh) animate(2500);
  }, [shown]);

  // A pick changes what is lit: draw again for a moment (the canvas rests when nothing moves).
  useEffect(() => {
    if (graph.current) animate(1200);
  }, [selected]);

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
      setSelected(data?.nodes.find((x) => x.id === n.id) ?? n);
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
        {pending && (
          <button onClick={applyUpdate} className="pointer-events-auto animate-pulse rounded-md border border-emerald-400/70 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-200 shadow-[0_0_14px_rgba(52,211,153,0.5)]" title="Add what is new since the map opened">
            ⟳ Update · {pending.nodes.length - (data?.nodes.length ?? 0) > 0 ? `${pending.nodes.length - (data?.nodes.length ?? 0)} new` : 'new'}
          </button>
        )}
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
        drag = move · scroll = zoom · click = connections · click again = open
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
      {revealed !== null && data && (
        <button onClick={skipIntro} className="absolute bottom-12 right-3 z-20 rounded-md border border-sky-700 bg-black/50 px-3 py-1 text-xs uppercase tracking-widest text-sky-200 hover:border-sky-400" style={{ fontFamily: MONO }}>
          Skip ⏭
        </button>
      )}
      {selected && (
        <ConnectionsPanel
          node={selected}
          nodes={data?.nodes ?? []}
          neighbours={[...(neighboursRef.current.get(selected.id) ?? [])]}
          onPick={(id) => centerOn(id)}
          onClose={() => {
            setSelected(null);
            focus.current = null;
          }}
        />
      )}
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
          <div className="mt-1 text-[10px] text-sky-400">{neighboursRef.current.get(hover.node.id)?.size ?? 0} connections · {selected?.id === hover.node.id ? (hover.node.link ? 'click again to open' : 'picked') : 'click to see them'}</div>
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

/** The picked bubble: what it is, how many connections, each one (click to go there), and Open. */
function ConnectionsPanel({ node, nodes, neighbours, onPick, onClose }: { node: MapNode; nodes: MapNode[]; neighbours: string[]; onPick: (id: string) => void; onClose: () => void }) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const groups = new Map<string, MapNode[]>();
  for (const id of neighbours) {
    const n = byId.get(id);
    if (n) (groups.get(n.kind) ?? groups.set(n.kind, []).get(n.kind)!).push(n);
  }
  const c = colorOf(node);
  return (
    <div className="absolute bottom-12 right-3 top-14 z-20 flex w-72 flex-col rounded-lg border bg-[#060a14]/90 text-xs backdrop-blur" style={{ borderColor: `${c}66`, fontFamily: MONO }}>
      <div className="flex items-start gap-2 border-b border-white/5 px-3 py-2">
        <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: c, boxShadow: `0 0 8px ${c}` }} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold" style={{ color: c }} title={node.label}>{node.label}</div>
          <div className="text-[10px] uppercase tracking-wider text-slate-500">{node.kind === 'chat' ? `${node.lock} chat` : node.kind}</div>
        </div>
        <button onClick={onClose} className="text-slate-500 hover:text-slate-200" title="Close">✕</button>
      </div>
      <div className="px-3 py-2 leading-relaxed text-slate-300">{node.info}</div>
      <div className="flex items-center gap-2 px-3 pb-2">
        <span className="text-lg font-semibold text-slate-100">{neighbours.length}</span>
        <span className="text-slate-400">connection{neighbours.length === 1 ? '' : 's'}</span>
        {node.link && (
          <button onClick={() => open(node.link)} className="ml-auto rounded border px-2 py-0.5 hover:bg-white/5" style={{ borderColor: `${c}88`, color: c }}>
            Open ↗
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1 pb-2">
        {[...groups.entries()].map(([kind, list]) => (
          <div key={kind} className="mb-1">
            <div className="px-2 py-1 text-[10px] uppercase tracking-widest text-slate-500">{kind} · {list.length}</div>
            {list.map((n) => (
              <button key={n.id} onClick={() => onPick(n.id)} className="flex w-full items-center gap-2 rounded px-2 py-0.5 text-left text-slate-300 hover:bg-sky-500/10 hover:text-sky-200" title={n.info}>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: colorOf(n) }} />
                <span className="truncate">{n.label}</span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
