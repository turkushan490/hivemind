import { folderOf, type Canvas, type CanvasGraph, ModelInfo, ModelRef, NodeConfig, NodeType, Project, ProviderInfo } from '@hivemind/shared';
import {
  addEdge,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { api } from '../api';
import { downloadText } from '../components/AnswerView';
import { QuestionBox, useAttachments } from '../components/QuestionBox';
import { MicButton } from '../voice';
import { toast } from '../notify';
import { useReplay } from '../run/replay';
import { Clock, useRun } from '../run/state';
import { PausePanel } from '../components/PausePanel';
import { History, ReplayBar } from './Replay';
import { useStored } from '../stored';
import { currentUnlock as unlockNow, useOnUnlockChange, useUnlock } from '../unlock';
import { useIsPhone } from '../phone';
import { OpenPicker, WorkflowSidebar } from './OpenPicker';
import { HiveEdge } from './HiveEdge';
import { HiveNode, InputMic, RunViews, type HiveFlowNode } from './HiveNode';
import { BuilderPanel } from './BuilderPanel';
import { Inspector } from './Inspector';
import { RepeatRun } from './RepeatRun';
import { ScheduleButton } from './ScheduleButton';
import { LiveRunsMenu } from './LiveRuns';
import { COMING_SOON, NODE_META, PALETTE, projectNames } from './meta';
import { newNodeId, TEMPLATE_GROUPS, TEMPLATES, type TemplateGroup } from './templates';

/** "hivebot" → "HiveBot", for the badge on workflows an app installed. */
const appName = (id: string) => (id.toLowerCase() === 'hivebot' ? 'HiveBot' : id);

/** Blocks that work on a project (a site template asks which one). */
const PROJECT_BLOCKS: NodeType[] = ['readProject', 'writeFiles', 'updateNotes', 'git', 'build', 'pause'];

const nodeTypes = { hive: HiveNode };
const edgeTypes = { hive: HiveEdge };
const ACTIVE = new Set(['loading', 'thinking', 'streaming']);
const DRAFT_KEY = 'hm.canvas.draft';

export const toFlow = (g: CanvasGraph): { nodes: HiveFlowNode[]; edges: Edge[] } => ({
  nodes: g.nodes.map((n) => ({ id: n.id, type: 'hive', position: n.position, data: { kind: n.type, label: n.label, config: n.config } })),
  edges: g.edges.map((e) => ({ id: e.id, source: e.source, target: e.target, type: 'hive' })),
});

const toGraph = (nodes: HiveFlowNode[], edges: Edge[]): CanvasGraph => ({
  nodes: nodes.map((n) => ({
    id: n.id,
    type: n.data.kind,
    label: n.data.label,
    position: { x: Math.round(n.position.x), y: Math.round(n.position.y) },
    config: n.data.config,
  })),
  edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
});

interface Draft {
  id?: string;
  name: string;
  folder?: string;
  hidden?: boolean;
  graph: CanvasGraph;
  saved?: string;
}

function loadDraft(): Draft | undefined {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Models to prefill a template with, so it runs right away: the three smallest local models as members
 * (fast), the largest one under 10 GB as judge (smartest that still fits). Cloud models fill gaps.
 * Ollama cloud stubs (a few KB on disk) are skipped.
 */
/** A good default image model: a realistic SDXL one when present, else the first image model. */
function pickImageModel(all: ModelInfo[]): ModelRef | undefined {
  const img = all.filter((m) => m.kind === 'image');
  const m = img.find((x) => /epicrealism|juggernaut|realvis|cyberrealistic/i.test(x.model)) ?? img[0];
  return m && { providerId: m.providerId, model: m.model };
}

export function prefillModels(all: ModelInfo[]): (ModelRef | undefined)[] {
  const ms = all.filter((m) => !m.kind);
  const ref = (m: ModelInfo): ModelRef => ({ providerId: m.providerId, model: m.model });
  const local = ms.filter((m) => m.sizeBytes !== undefined && m.sizeBytes > 50e6).sort((a, b) => a.sizeBytes! - b.sizeBytes!);
  const cloud = ms.filter((m) => m.sizeBytes === undefined);
  const members = [...local, ...cloud].slice(0, 3);
  const judge = [...local].reverse().find((m) => m.sizeBytes! < 10e9) ?? cloud[0] ?? members.at(-1);
  if (!members.length) return [];
  return [members[0], members[1] ?? members[0], members[2] ?? members[0], judge ?? members[0]].map(ref);
}

export function CanvasPage(props: { active: boolean; onProblem: () => void; followRequest?: FollowRequest }) {
  return (
    <ReactFlowProvider>
      <Editor {...props} />
    </ReactFlowProvider>
  );
}

/** A run to follow on the canvas (Activity → Follow on canvas); n changes on every click, also for the same run. */
export interface FollowRequest {
  runId: string;
  title: string;
  n: number;
}

function Editor({ active, onProblem, followRequest }: { active: boolean; onProblem: () => void; followRequest?: FollowRequest }) {
  const flow = useReactFlow<HiveFlowNode, Edge>();
  const initial = useRef(loadDraft());
  const [nodes, setNodes, onNodesChange] = useNodesState<HiveFlowNode>(initial.current ? toFlow(initial.current.graph).nodes : []);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initial.current ? toFlow(initial.current.graph).edges : []);
  const [doc, setDoc] = useState<{ id?: string; name: string; folder?: string; hidden?: boolean }>({ id: initial.current?.id, name: initial.current?.name ?? 'My canvas', folder: initial.current?.folder, hidden: initial.current?.hidden });
  // The graph as last saved, to know if there are unsaved changes.
  const [saved, setSaved] = useState<string | undefined>(initial.current?.saved);
  const [canvases, setCanvases] = useState<Canvas[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [question, setQuestion] = useStored('canvas.question', '');
  const [showTemplates, setShowTemplates] = useState(false);
  const [templateGroup, setTemplateGroup] = useStored<TemplateGroup>('canvas.templateGroup', 'Everyday');
  const run = useRun(onProblem);
  const replay = useReplay();
  const replaying = !!replay.run;
  // While replaying, the canvas shows the replayed run; your own canvas waits here untouched.
  const backup = useRef<{ nodes: HiveFlowNode[]; edges: Edge[]; doc: { id?: string; name: string }; saved?: string } | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  /** A run started elsewhere (the API, DungeonMind, a schedule) that the canvas shows live. */
  const [watching, setWatching] = useState<{ runId: string; title: string }>();
  const [showFile, setShowFile] = useState(false);
  // GPU priority for this run (1 = first … 200), remembered per browser. Run several canvases and the lower number goes first.
  const [priority, setPriority] = useState<number>(() => {
    const n = Number(localStorage.getItem('hivemind.priority'));
    return Number.isFinite(n) && n >= 1 && n <= 200 ? Math.round(n) : 100;
  });
  useEffect(() => {
    localStorage.setItem('hivemind.priority', String(priority));
  }, [priority]);
  const [panel, setPanel] = useStored<'inspector' | 'builder'>('canvas.panel', 'inspector');
  /** PC only: the blocks panel and the Inspector/Builder panel fold away to a thin edge with an arrow. */
  const [blocksOpen, setBlocksOpen] = useStored('canvas.blocksOpen', true);
  const [sideOpen, setSideOpen] = useStored('canvas.sideOpen', true);
  /** Canvases before each Builder change, for Undo. */
  const undoStack = useRef<{ nodes: HiveFlowNode[]; edges: Edge[] }[]>([]);
  const views = replaying ? replay.views : run.views;
  const shownFinal = replaying ? replay.final : run.final;
  const shownErrors = replaying ? replay.errors : run.errors;

  const graph = useMemo(() => toGraph(nodes, edges), [nodes, edges]);
  const graphJson = useMemo(() => JSON.stringify(graph), [graph]);
  const dirty = saved !== JSON.stringify({ name: doc.name, graph: JSON.parse(graphJson) });

  const loadLists = useCallback(async () => {
    const [m, p, c] = await Promise.all([
      api<{ models: ModelInfo[] }>('/api/models', { quiet: true }).catch(() => ({ models: [] })),
      api<ProviderInfo[]>('/api/providers', { quiet: true }).catch(() => []),
      api<Canvas[]>('/api/canvases', { quiet: true }).catch(() => []),
    ]);
    setModels(m.models);
    setProviders(p);
    setCanvases(c);
    return m.models;
  }, []);

  // First open: lists, and a council template when there is nothing to show yet.
  useEffect(() => {
    if (!active) return;
    loadLists().then((ms) => {
      if (!initial.current && nodes.length === 0) applyTemplate('council', ms, true);
    });
    // The canvas has no size while its tab is hidden; fit again once it is visible.
    const t = setTimeout(() => flow.fitView({ padding: 0.2 }), 80);
    return () => clearTimeout(t);
  }, [active]);

  // Every change is kept as a local draft, so nothing is lost on reload or tab switch.
  useEffect(() => {
    // A replayed or followed run is not your draft.
    if (replaying || watching) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ id: doc.id, name: doc.name, folder: doc.folder, hidden: doc.hidden, graph: JSON.parse(graphJson), saved } satisfies Draft));
    } catch {}
  }, [graphJson, doc, saved, replaying, watching]);

  // The open workflow's folder and hidden flag follow the saved one (a draft from before a reload may not know them).
  useEffect(() => {
    const c = doc.id ? canvases.find((x) => x.id === doc.id) : undefined;
    if (c && ((c.folder ?? '') !== (doc.folder ?? '') || !!c.hidden !== !!doc.hidden)) setDoc((d) => ({ ...d, folder: c.folder ?? '', hidden: !!c.hidden }));
  }, [canvases, doc.id]);

  // The last run of the open workflow (from any app: this screen, another tab, the phone, the robot), so switching
  // away never loses it: a bar offers its result, or to follow it while it still runs.
  const [lastRun, setLastRun] = useState<{ id: string; status: string; startedAt: string; question: string }>();
  useEffect(() => {
    if (!active || !doc.id || replaying || watching) return setLastRun(undefined);
    let gone = false;
    api<{ id: string; canvasId?: string; status: string; startedAt: string; question: string }[]>('/api/runs', { quiet: true })
      .then((list) => {
        if (gone) return;
        const r = list.find((x) => x.canvasId === doc.id);
        setLastRun(r && { id: r.id, status: r.status, startedAt: r.startedAt, question: r.question });
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [active, doc.id, replaying, watching, run.final, run.runId]);

  const confirmDiscard = () => !dirty || nodes.length === 0 || confirm('You have unsaved changes on this workflow. Throw them away?');

  const show = (g: CanvasGraph) => {
    const f = toFlow(g);
    setNodes(f.nodes);
    setEdges(f.edges);
    run.reset();
    setTimeout(() => flow.fitView({ padding: 0.2, duration: 300 }), 50);
  };

  const enterReplay = async (id: string) => {
    setShowHistory(false);
    if (run.running) return toast('Wait until the current run is finished', 'info');
    try {
      const data = await replay.open(id);
      const g = data.events.find((e) => e.type === 'run_start')?.graph;
      if (!g) {
        replay.close();
        return toast('This run has nothing to replay', 'info');
      }
      if (!backup.current) backup.current = { nodes, edges, doc, saved };
      followed.current = '';
      show(g);
      // Start after the canvas has been fitted, so the camera can follow from the first block.
      setTimeout(() => replay.setPlaying(true), 700);
    } catch {}
  };

  /** Shows a run that was started elsewhere, live, with its own workflow; your workflow waits untouched. */
  const watchRun = (req: FollowRequest) => {
    if (run.running && !watching) return toast('Wait until your own run is finished', 'info');
    if (replaying) replay.close();
    if (!backup.current) backup.current = { nodes, edges, doc, saved };
    followed.current = '';
    setWatching({ runId: req.runId, title: req.title });
    // Saving now makes a new workflow (a copy), never overwrites yours.
    setDoc({ name: `Copy of ${req.title}`.slice(0, 80) });
    setSaved(undefined);
    run.follow(req.runId, (g) => {
      const f = toFlow(g);
      setNodes(f.nodes);
      setEdges(f.edges);
      setTimeout(() => flow.fitView({ padding: 0.2, duration: 300 }), 50);
    });
  };

  const stopWatching = () => {
    run.reset();
    setWatching(undefined);
    const b = backup.current;
    backup.current = null;
    if (b) {
      setNodes(b.nodes);
      setEdges(b.edges);
      setDoc(b.doc);
      setSaved(b.saved);
    }
    setTimeout(() => flow.fitView({ padding: 0.2, duration: 400 }), 50);
  };

  useEffect(() => {
    if (followRequest) watchRun(followRequest);
    // Only a new request (n) opens a run; the rest of watchRun's inputs are read when it does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followRequest?.n]);

  const exitReplay = () => {
    replay.close();
    const b = backup.current;
    backup.current = null;
    if (b) {
      setNodes(b.nodes);
      setEdges(b.edges);
      setDoc(b.doc);
      setSaved(b.saved);
    }
    setTimeout(() => flow.fitView({ padding: 0.2, duration: 400 }), 50);
  };

  /** Keep the replayed canvas as a new, unsaved canvas to edit. */
  const editCopy = () => {
    const b = backup.current;
    const bDirty = b && b.saved !== JSON.stringify({ name: b.doc.name, graph: toGraph(b.nodes, b.edges) });
    if (bDirty && !confirm('Your workflow has unsaved changes. Replace it with this run’s workflow?')) return;
    backup.current = null;
    replay.close();
    setNodes((ns) => ns.map((n) => ({ ...n, selected: false })));
    setDoc({ name: `Copy of run: ${replay.run?.question.slice(0, 30) ?? ''}` });
    setSaved(undefined);
  };

  /** Colibri's models (inside HiveMind): one to chat, one for code, and the same chat model on its decisions side. */
  function colibriModels(ms: typeof models) {
    const fast = ms.filter((m) => !m.kind && / \(colibri\)$/.test(m.name));
    const chat = fast.find((m) => !/coder/i.test(m.model)) ?? fast[0];
    if (!chat) return undefined;
    const coder = fast.find((m) => /coder/i.test(m.model)) ?? chat;
    const decide = ms.find((m) => m.kind === 'decision' && / \(colibri/.test(m.name) && m.model === chat.model);
    const ref = (m: { providerId: string; model: string }) => ({ providerId: m.providerId, model: m.model });
    return { chat: ref(chat), coder: ref(coder), ...(decide && { decide: ref(decide) }) };
  }

  function applyTemplate(id: string, ms = models, skipConfirm = false) {
    if (!skipConfirm && !confirmDiscard()) return;
    const t = TEMPLATES.find((x) => x.id === id)!;
    const refs = prefillModels(ms);
    const d = ms.find((m) => m.kind === 'decision');
    // A colibri giant model, for the templates with work that may take hours.
    const slow = ms.find((m) => !m.kind && / \(colibri, slow\)$/.test(m.name));
    const graph = t.build({
      text: refs.slice(0, 3),
      judge: refs[3],
      image: pickImageModel(ms),
      ...(d && { decision: { providerId: d.providerId, model: d.model } }),
      ...(slow && { slow: { providerId: slow.providerId, model: slow.model } }),
      ...(colibriModels(ms) && { colibri: colibriModels(ms) }),
    });
    show(graph);
    setDoc({ name: t.name });
    setSaved(undefined);
    setShowTemplates(false);
    // Project templates: which project they work on (all their project blocks get it; "" keeps vars.project).
    if (graph.nodes.some((n) => PROJECT_BLOCKS.includes(n.type)) && !skipConfirm) void pickProject(graph);
  }

  async function pickProject(graph: CanvasGraph) {
    const projects = await api<Project[]>('/api/projects', { quiet: true }).catch(() => [] as Project[]);
    const list = projects.map((p) => p.name).join(', ');
    const answer = prompt(
      projects.length
        ? `Which project should this workflow work on? Your projects: ${list}\n\nType a name (a new name makes a new project), or leave it empty to send vars.project with each run.`
        : 'Name a new project for this workflow (a folder of files that stays between runs), or leave it empty to send vars.project with each run.',
      projects[0]?.name ?? 'My site',
    );
    if (!answer?.trim()) return;
    let p = projects.find((x) => x.name.toLowerCase() === answer.trim().toLowerCase());
    if (!p) p = await api<Project>('/api/projects', { body: { name: answer.trim() } }).catch(() => undefined);
    if (!p) return;
    projectNames.set(p.id, p.name);
    show({ ...graph, nodes: graph.nodes.map((n) => (PROJECT_BLOCKS.includes(n.type) ? { ...n, config: { ...n.config, project: p!.id } } : n)) });
    toast(`This workflow works on the project ${p.name}`, 'ok');
  }

  // Workflows saved elsewhere (another tab, the API, DungeonMind) show without reloading the page.
  const refreshCanvases = () => void api<Canvas[]>('/api/canvases', { quiet: true }).then(setCanvases, () => {});
  // Unlock mode switched: the hidden workflows come or go; a hidden one on screen is closed when it locks.
  const unlock = useUnlock();
  useOnUnlockChange(() => {
    refreshCanvases();
    if (doc.hidden && !unlockNow().unlocked) {
      show({ nodes: [], edges: [] });
      setDoc({ name: 'My canvas' });
      setSaved(JSON.stringify({ name: 'My canvas', graph: { nodes: [], edges: [] } }));
    }
  });

  const openCanvas = (c: Canvas) => {
    if (!confirmDiscard()) return;
    show({ nodes: c.nodes, edges: c.edges });
    setDoc({ id: c.id, name: c.name, folder: c.folder ?? '', hidden: !!c.hidden });
    setSaved(JSON.stringify({ name: c.name, graph: { nodes: c.nodes, edges: c.edges } }));
  };

  // R103: Settings → Timers opens the workflow a schedule belongs to.
  useEffect(() => {
    const go = (e: Event) => {
      const c = canvases.find((x) => x.id === (e as CustomEvent<string>).detail);
      if (c) openCanvas(c);
    };
    window.addEventListener('hm:open-workflow', go);
    return () => window.removeEventListener('hm:open-workflow', go);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvases]);

  /**
   * H28: the saved workflow may have changed since this screen opened it (an app like HiveBot updated it). Without own
   * changes the saved one is loaded and used; with own changes the person decides. Returns the graph to use, or
   * undefined to stop.
   */
  const freshGraph = async (purpose: 'run' | 'save'): Promise<CanvasGraph | undefined> => {
    if (!doc.id || !saved) return graph;
    const list = await api<Canvas[]>('/api/canvases', { quiet: true }).catch(() => undefined);
    const c = list?.find((x) => x.id === doc.id);
    if (!c) return graph;
    const server = { nodes: c.nodes, edges: c.edges };
    const loaded = (JSON.parse(saved) as { graph: CanvasGraph }).graph;
    if (JSON.stringify(server) === JSON.stringify(loaded)) return graph;
    const who = c.managedBy ? appName(c.managedBy) : 'someone else';
    setCanvases(list!);
    if (!dirty) {
      show(server);
      setSaved(JSON.stringify({ name: c.name, graph: server }));
      toast(`This workflow was changed by ${who}: loaded the saved one`, 'info');
      return purpose === 'save' ? undefined : server;
    }
    if (purpose === 'run') {
      return confirm(`This workflow was changed by ${who} after you opened it.

OK = run the saved one (your changes stay on the screen)
Cancel = run your copy on the screen`) ? server : graph;
    }
    return confirm(`This workflow was changed by ${who} after you opened it.

Save your copy over it? (Cancel keeps the saved one)`) ? graph : undefined;
  };

  const save = async (shared?: boolean) => {
    if (!(await freshGraph('save'))) return;
    const name = doc.name.trim() || 'My canvas';
    // An app keeps this workflow up to date: saving your own changes stops that (the app then leaves it alone).
    const app = canvases.find((x) => x.id === doc.id)?.managedBy;
    if (app && !confirm(`Installed by ${appName(app)} — the app may update this workflow.\n\nKeep your changes? ${appName(app)} then stops updating it.`)) return;
    const c = await api<Canvas>(`/api/canvases${doc.id ? `/${doc.id}` : ''}`, { method: 'PUT', body: { name, ...graph, ...(shared !== undefined && { shared }), ...(app && { managedBy: null }), ...(doc.folder !== undefined && { folder: doc.folder.trim() || null }), ...(unlock.unlocked && { hidden: !!doc.hidden }) } });
    setDoc({ id: c.id, name: c.name, folder: c.folder ?? '', hidden: !!c.hidden });
    setSaved(JSON.stringify({ name: c.name, graph: { nodes: c.nodes, edges: c.edges } }));
    setCanvases(await api<Canvas[]>('/api/canvases', { quiet: true }).catch(() => canvases));
    toast(shared === undefined ? `Saved "${c.name}"` : c.shared ? `Saved "${c.name}" — everyone can use it now` : `Saved "${c.name}" — only you can use it now`, 'ok');
  };
  // Canvases others shared show up in Use mode, not here: only your own can be edited.
  const mine = canvases.filter((c) => c.mine !== false);
  const sharedNow = !!canvases.find((c) => c.id === doc.id)?.shared;

  const remove = async () => {
    if (!doc.id || !confirm(`Delete the workflow "${doc.name}"?`)) return;
    await api(`/api/canvases/${doc.id}`, { method: 'DELETE' });
    setDoc({ name: doc.name });
    setSaved(undefined);
    setCanvases((l) => l.filter((c) => c.id !== doc.id));
    toast('Canvas deleted (still open as an unsaved copy)', 'info');
  };

  // Ctrl+S saves.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save().catch(() => {});
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---- Wiring ----
  const wouldLoop = (source: string, target: string) => {
    // Walking forward from the target: reaching the source again means a cycle.
    const seen = new Set<string>();
    const stack = [target];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === source) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      edges.filter((e) => e.source === id).forEach((e) => stack.push(e.target));
    }
    return false;
  };
  const isValidConnection = (c: Connection | Edge) =>
    !!c.source && !!c.target && c.source !== c.target && !edges.some((e) => e.source === c.source && e.target === c.target) && !wouldLoop(c.source, c.target);
  const onConnect = (c: Connection) => {
    if (replaying) return;
    if (!isValidConnection(c)) return toast('That wire would make a loop', 'info');
    setEdges((es) => addEdge({ ...c, id: `${c.source}->${c.target}`, type: 'hive' }, es));
  };

  // ---- Adding blocks ----
  const addNode = (kind: NodeType, position?: { x: number; y: number }) => {
    if (kind === 'input' && nodes.some((n) => n.data.kind === 'input')) return toast('A canvas has one Question block', 'info');
    // Clicked (not dropped): start at the middle of the view and step down until no block is in the way.
    let pos = position ?? flow.screenToFlowPosition({ x: window.innerWidth / 2 - 120, y: window.innerHeight / 2 - 60 });
    if (!position) {
      const taken = (p: { x: number; y: number }) => nodes.some((n) => Math.abs(n.position.x - p.x) < 250 && Math.abs(n.position.y - p.y) < 110);
      for (let i = 0; i < 20 && taken(pos); i++) pos = { x: pos.x + (i % 2 ? 40 : 0), y: pos.y + 120 };
    }
    const id = newNodeId(kind);
    // New blocks reuse the last model of the same kind: image blocks an image model, Decide a decision model, the rest a text model.
    const modelKind = (k: NodeType) => (k === 'image' ? 'image' : k === 'decide' ? 'decision' : 'text');
    const firstDecision = models.find((m) => m.kind === 'decision');
    const lastModel =
      [...nodes].reverse().find((n) => n.data.config.model && modelKind(n.data.kind) === modelKind(kind))?.data.config.model ??
      (kind === 'image' ? pickImageModel(models) : kind === 'decide' && firstDecision ? { providerId: firstDecision.providerId, model: firstDecision.model } : undefined);
    const meta = NODE_META[kind];
    const config: NodeConfig = meta.usesModel && lastModel ? { model: lastModel } : {};
    // Debate / Vote start with fast models filled in; change them in the inspector.
    if (meta.multiModel) {
      const picks = prefillModels(models);
      config.models = [...new Map(picks.slice(0, 3).map((m) => [`${m!.providerId}|${m!.model}`, m!])).values()].slice(0, Math.max(meta.multiModel, 2));
    }
    if (kind === 'memory') config.key = 'default';
    if (kind === 'decide') config.questions = [{ name: 'spam', type: 'noul', instructions: 'Is this spam?' }];
    // Training blocks start with a dataset name, and Train with a base that fits a 16 GB GPU.
    if (kind === 'generate') Object.assign(config, { dataset: 'My dataset', count: 10, prompt: 'Short, friendly answers to questions about …' });
    if (kind === 'dataset' || kind === 'evaluate') config.dataset = 'My dataset';
    if (kind === 'train') Object.assign(config, { dataset: 'My dataset', trainBase: 'unsloth/Qwen3.5-2B', trainName: `my-model:${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`, epochs: 2 });
    if (kind === 'deploy') config.canvasPattern = 'dnd-*';
    // With a decision provider, new Routers decide with Jev: much faster and nearly free.
    if (kind === 'router' && firstDecision) Object.assign(config, { decideWith: 'jev', decider: { providerId: firstDecision.providerId, model: firstDecision.model } });
    setNodes((ns) => [...ns.map((n) => ({ ...n, selected: false })), { id, type: 'hive', position: pos, selected: true, data: { kind, config } }]);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const kind = e.dataTransfer.getData('application/hivemind') as NodeType;
    if (kind) addNode(kind, flow.screenToFlowPosition({ x: e.clientX - 120, y: e.clientY - 40 }));
  };

  const selected = nodes.find((n) => n.selected);
  // Phone: the block palette and the inspector open as bottom sheets over the workflow.
  const phone = useIsPhone();
  const [phoneTools, setPhoneTools] = useState(false);
  // P9: the canvas grows or shrinks with the phone toolbar: fit the blocks into what is left.
  useEffect(() => {
    if (!phone) return;
    const t = setTimeout(() => flow.fitView({ padding: 0.2, duration: 200 }), 120);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, phoneTools]);
  const [sheet, setSheet] = useState<'palette' | 'panel' | null>(null);
  useEffect(() => {
    if (phone && selected) setSheet('panel');
  }, [phone, selected?.id]);
  const updateNode = (id: string, patch: { label?: string; config?: Partial<NodeConfig> }) =>
    setNodes((ns) =>
      ns.map((n) =>
        n.id === id ? { ...n, data: { ...n.data, ...(patch.label !== undefined && { label: patch.label }), config: { ...n.data.config, ...patch.config } } } : n,
      ),
    );

  // ---- Running ----
  const startRun = async (q = question) => {
    followed.current = '';
    if (!q.trim()) return toast('Type a question first', 'info');
    const input = nodes.find((n) => n.data.kind === 'input');
    if (!input) return toast('Add a Question block', 'info');
    if (!edges.some((e) => e.source === input.id)) return toast('Wire the Question block to something', 'info');
    const noModel = nodes.filter((n) => {
      const c = n.data.config;
      // A Router that routes by a value ("{{vars.character}}") needs no model, like on the server.
      const optional = (n.data.kind === 'llm' && !!c.auto) || (n.data.kind === 'router' && ((c.decideWith === 'jev' && !!c.decider) || !!c.routeBy?.trim()));
      return NODE_META[n.data.kind].usesModel && !c.model && !optional;
    });
    if (noModel.length) {
      setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === noModel[0].id })));
      return toast(`Pick a model for "${noModel[0].data.label || NODE_META[noModel[0].data.kind].title}"`, 'info');
    }
    setNodes((ns) => ns.map((n) => ({ ...n, selected: false })));
    try {
      const use = await freshGraph('run');
      if (!use) return;
      await run.start({ question: q.trim(), graph: use, canvasId: doc.id, priority });
    } catch {}
  };

  // The question box: the text plus its pictures, files and audio.
  // Pictures and files for a hidden workflow are hidden too.
  const attachments = useAttachments(!!doc.hidden);
  const askWithAttachments = async () => {
    if (attachments.busy) return toast('Wait until the attachments are read', 'info');
    const q = attachments.compose(question);
    await startRun(q);
    if (q !== question.trim()) attachments.clear();
  };

  // The mic on the Question block: what was said becomes the question, and the canvas runs.
  const startRunRef = useRef(startRun);
  startRunRef.current = startRun;
  const runningRef = useRef(false);
  runningRef.current = run.running || replaying;
  const onSpoken = useCallback(
    (text: string) => {
      setQuestion(text);
      if (runningRef.current) return toast('A run is going: the question is filled in, press Run when it is done', 'info');
      startRunRef.current(text);
    },
    [setQuestion],
  );

  // Camera follows the block that is working, then shows the whole canvas when the run ends.
  const [follow, setFollow] = useStored('canvas.follow', true);
  const followed = useRef('');
  useEffect(() => {
    if (!follow || (!run.runId && !replaying)) return;
    const activeId = Object.entries(views).find(([, v]) => ACTIVE.has(v.state))?.[0];
    if (activeId && activeId !== followed.current) {
      const node = flow.getNode(activeId);
      if (!node) return;
      followed.current = activeId;
      const w = node.measured?.width ?? 256;
      const h = node.measured?.height ?? 160;
      flow.setCenter(node.position.x + w / 2, node.position.y + h / 2, { zoom: 1.15, duration: 900 });
    } else if (!activeId && shownFinal && followed.current !== 'all') {
      followed.current = 'all';
      flow.fitView({ duration: 900, padding: 0.2 });
    }
  }, [views, shownFinal, follow, replaying]);

  return (
    <div className={`flex min-h-[420px] flex-col overflow-hidden rounded-lg border border-[#30363d] md:h-[calc(100dvh-88px)] md:min-h-[520px] ${phone ? 'h-[calc(100dvh-4.5rem-var(--hm-bar))]' : 'h-[calc(100dvh-124px)]'}`}>
      <div className="flex flex-wrap items-center gap-2 border-b border-[#30363d] bg-[#161b22] px-3 py-2">
        <input
          className={`input py-1 font-semibold ${phone ? 'min-w-0 flex-1' : 'w-full sm:w-48'}`}
          value={doc.name}
          onChange={(e) => setDoc((d) => ({ ...d, name: e.target.value }))}
          aria-label="Canvas name"
        />
        {phone && (
          // P9: on a phone the toolbar is one row (name + ⋯ + the ask box); the rest folds out of "⋯".
          <button className={`btn-ghost shrink-0 px-3 ${phoneTools ? 'bg-[#21262d] text-white' : ''}`} aria-label="Workflow tools" aria-expanded={phoneTools} onClick={() => setPhoneTools((o) => !o)}>
            ⋯
          </button>
        )}
        <div className={phone && !phoneTools ? 'hidden' : 'contents'}>
        <input
          className="input w-full py-1 text-sm sm:w-32"
          list="hm-folders"
          value={doc.folder ?? ''}
          placeholder={`📁 ${folderOf({ name: doc.name, managedBy: canvases.find((x) => x.id === doc.id)?.managedBy })}`}
          title="Folder in Open… (saved with Save). Empty: sorted by the name."
          onChange={(e) => setDoc((d) => ({ ...d, folder: e.target.value }))}
          aria-label="Folder"
        />
        {unlock.unlocked && (
          <button
            className={`w-8 shrink-0 rounded py-1 text-center text-sm ${doc.hidden ? 'bg-rose-500/20' : 'opacity-40 hover:opacity-100'}`}
            title={doc.hidden ? 'Hidden workflow: only shows while unlocked, uses the hidden memory. Click to make it normal (then Save).' : 'Make this a hidden workflow (then Save)'}
            aria-pressed={!!doc.hidden}
            onClick={() => setDoc((d) => ({ ...d, hidden: !d.hidden }))}
          >
            {doc.hidden ? '🔓' : '🔒'}
          </button>
        )}
        <datalist id="hm-folders">
          {[...new Set(mine.map((c) => folderOf(c)))].sort().map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
        {dirty && !replaying && <span className="text-xs text-amber-400" title="Kept as a draft in this browser until you save">unsaved</span>}
        {(() => {
          const app = !watching && !replaying ? canvases.find((x) => x.id === doc.id)?.managedBy : undefined;
          return app ? (
            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-xs text-sky-300" title="The app may update this workflow. Saving your own changes stops that.">
              Installed by {appName(app)} — the app may update this
            </span>
          ) : null;
        })()}
        <button className="btn-ghost" onClick={() => save().catch(() => {})} title="Ctrl+S">
          Save
        </button>
        {/* On a PC the list sits on the left (WorkflowSidebar); the phone keeps the dropdown. */}
        {phone && <OpenPicker canvases={mine} onOpen={openCanvas} onRefresh={refreshCanvases} appName={appName} currentId={doc.id} />}
        <div className="relative">
          <button className="btn-ghost" onClick={() => setShowFile((s) => !s)} disabled={replaying}>
            File ▾
          </button>
          {showFile && (
            <div className="absolute z-40 mt-1 w-64 space-y-0.5 rounded-lg border border-[#30363d] bg-[#161b22] p-1 shadow-xl" onMouseLeave={() => setShowFile(false)}>
              <button
                className="block w-full rounded px-3 py-2 text-left text-sm hover:bg-[#21262d]"
                onClick={() => {
                  setShowFile(false);
                  // The canvas as it is on screen, saved or not.
                  downloadText(`${doc.name || 'canvas'}.hivemind.json`, JSON.stringify({ hivemind: 1, type: 'canvas', name: doc.name, ...graph }, null, 2), 'application/json');
                }}
              >
                Export this workflow
                <span className="block text-xs text-slate-500">a .hivemind.json file to share or back up</span>
              </button>
              <a className="block rounded px-3 py-2 text-sm hover:bg-[#21262d]" href="/api/export/canvases.zip" onClick={() => setShowFile(false)}>
                Export all workflows
                <span className="block text-xs text-slate-500">one ZIP with every saved workflow</span>
              </a>
              <label className="block cursor-pointer rounded px-3 py-2 text-sm hover:bg-[#21262d]">
                Import workflows…
                <span className="block text-xs text-slate-500">.hivemind.json or ZIP — added as new canvases</span>
                <input
                  type="file"
                  className="hidden"
                  accept=".json,.zip,application/json,application/zip"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    setShowFile(false);
                    if (!f) return;
                    const zip = f.name.toLowerCase().endsWith('.zip');
                    const res = await fetch('/api/import/canvases', {
                      method: 'POST',
                      headers: { 'content-type': zip ? 'application/zip' : 'application/json' },
                      body: zip ? f : await f.text(),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (!res.ok) return toast(data.error ?? `Import failed (HTTP ${res.status})`);
                    const created = data.created as { id: string; name: string }[];
                    const list = await api<Canvas[]>('/api/canvases', { quiet: true }).catch(() => canvases);
                    setCanvases(list);
                    toast(`Imported ${created.length} workflow${created.length === 1 ? '' : 'es'}`, 'ok');
                    const first = list.find((c) => c.id === created[0]?.id);
                    if (first) openCanvas(first);
                  }}
                />
              </label>
            </div>
          )}
        </div>
        <LiveRunsMenu followingId={watching?.runId} onFollow={(runId, title) => watchRun({ runId, title, n: Date.now() })} />
        <div className="relative">
          <button className="btn-ghost" onClick={() => setShowHistory((s) => !s)}>
            History ▾
          </button>
          {showHistory && <History onPick={enterReplay} onClose={() => setShowHistory(false)} />}
        </div>
        <div className="relative">
          <button className="btn-ghost" disabled={replaying} onClick={() => setShowTemplates((s) => !s)}>
            New ▾
          </button>
          {showTemplates && (
            <div className="absolute z-30 mt-1 w-[520px] rounded-lg border border-[#30363d] bg-[#161b22] shadow-xl">
              <div className="flex flex-wrap gap-1 border-b border-[#30363d] p-2">
                {TEMPLATE_GROUPS.map((g) => (
                  <button
                    key={g}
                    className={`rounded-full px-3 py-1 text-xs ${templateGroup === g ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-[#21262d]'}`}
                    onClick={() => setTemplateGroup(g)}
                  >
                    {g}
                  </button>
                ))}
              </div>
              <div className="grid max-h-[60vh] grid-cols-2 gap-1 overflow-y-auto p-2">
                {TEMPLATES.filter((t) => t.group === templateGroup).map((t) => {
                  const noImage = t.needsImage && !models.some((m) => m.kind === 'image');
                  const noDecision = t.needsDecision && !models.some((m) => m.kind === 'decision');
                  return (
                    <button
                      key={t.id}
                      className="rounded-lg border border-[#30363d] px-3 py-2 text-left hover:border-indigo-500 hover:bg-[#21262d]"
                      onClick={() => applyTemplate(t.id)}
                    >
                      <div className="text-sm font-medium">{t.name}</div>
                      <div className="text-xs text-slate-400">{t.description}</div>
                      {noImage && <div className="mt-1 text-[11px] text-amber-300">Needs an image model: add ComfyUI in Settings</div>}
                      {noDecision && <div className="mt-1 text-[11px] text-amber-300">Needs a decision model: add TypeSafe (Jev) or Ollama decision models in Settings</div>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
        {doc.id && (
          <button
            className={`btn-ghost ${sharedNow ? 'border-emerald-700 text-emerald-300' : ''}`}
            title={sharedNow ? 'Everyone (also viewers) can use this canvas in Use mode and through the API. Click to make it private (saves).' : 'Let everyone (also viewers) use this canvas in Use mode and through the API — it runs with your AI providers. Saves the canvas.'}
            onClick={() => save(!sharedNow).catch(() => {})}
          >
            {sharedNow ? 'Shared' : 'Share'}
          </button>
        )}
        {doc.id && !replaying && <ScheduleButton canvasId={doc.id} />}
        {doc.id && (
          <button className="btn-ghost text-red-400" onClick={() => remove().catch(() => {})}>
            Delete
          </button>
        )}
        </div>
        {watching && !replaying ? (
          <div className="ml-auto flex min-w-0 basis-full flex-1 items-center md:min-w-[320px] md:basis-[420px] gap-2 overflow-hidden rounded-md border border-sky-700 bg-sky-950/40 px-3 py-1.5 text-sm">
            <span className={`shrink-0 font-semibold ${run.running ? 'text-sky-200' : 'text-slate-300'}`}>{run.running ? '● Live' : 'Finished'}</span>
            <span className="min-w-0 flex-1 truncate text-slate-300" title={watching.title}>
              {watching.title}
            </span>
            <label className="flex shrink-0 items-center gap-1.5 text-xs text-slate-400" title="The view glides to the block that is working">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
            </label>
            {run.running && (
              <button className="btn shrink-0 bg-red-600 hover:bg-red-500" onClick={run.cancel}>
                Stop
              </button>
            )}
            <button className="btn-ghost shrink-0" onClick={stopWatching}>
              Back to my workflow
            </button>
          </div>
        ) : replaying ? (
          <div className="ml-auto flex min-w-0 basis-full flex-1 items-center md:min-w-[320px] md:basis-[420px] gap-2 overflow-hidden rounded-md border border-violet-700 bg-violet-950/40 px-3 py-1.5 text-sm">
            <span className="shrink-0 font-semibold text-violet-200">Replay</span>
            <span className="min-w-0 flex-1 truncate text-slate-300" title={replay.run!.question}>“{replay.run!.question}”</span>
            <button className="btn-ghost shrink-0" onClick={editCopy} title="Open this run’s canvas for editing">
              Edit a copy
            </button>
            <button className="btn shrink-0" onClick={exitReplay}>
              Exit replay
            </button>
          </div>
        ) : (
        <div className={`ml-auto flex min-w-0 basis-full flex-1 items-center gap-2 md:min-w-[320px] md:basis-auto md:flex-nowrap ${phone ? 'flex-nowrap' : 'flex-wrap'}`}>
          <div className={`flex min-w-0 flex-1 ${phone ? '' : 'basis-full md:basis-auto'}`}>
            <QuestionBox
              value={question}
              onChange={setQuestion}
              onSubmit={() => !run.running && askWithAttachments()}
              attachments={attachments}
              compact
              placeholder={phone ? 'Ask this workflow…' : 'Ask this canvas a question… (📎 pictures, PDFs, files, audio; Shift+Enter for a new line)'}
            />
          </div>
          <MicButton size="sm" disabled={run.running} onText={(text) => setQuestion((question ? `${question} ` : '') + text)} />
          <label className={`${phone && !phoneTools ? 'hidden' : 'flex'} shrink-0 items-center gap-1.5 text-xs text-slate-400`} title="The view glides to the block that is working">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow
          </label>
          <label
            className={`${phone && !phoneTools ? 'hidden' : 'flex'} shrink-0 items-center gap-1 text-xs text-slate-400`}
            title="GPU priority: 1 runs first, 200 last (default 100). When a local GPU is busy, the waiting run with the lowest number goes next. T3 Code runs at 100."
          >
            Prio
            <input
              type="number"
              min={1}
              max={200}
              value={priority}
              onChange={(e) => setPriority(Math.min(200, Math.max(1, Math.round(Number(e.target.value) || 100))))}
              className="w-14 rounded border border-[#30363d] bg-[#0d1117] px-1 py-0.5 text-slate-200"
            />
          </label>
          {run.running ? (
            <button className="btn bg-red-600 hover:bg-red-500" onClick={run.cancel}>
              Stop
            </button>
          ) : (
            <button className="btn" disabled={attachments.busy} onClick={() => askWithAttachments()}>
              Run
            </button>
          )}
          {(!phone || phoneTools) && <RepeatRun canvasId={doc.id} question={question} />}
        </div>
        )}
      </div>

      {lastRun && lastRun.id !== run.runId && !replaying && !watching && (
        <div className="flex flex-wrap items-center gap-2 border-b border-[#30363d] bg-[#11161d] px-3 py-1.5 text-xs text-slate-300">
          <span className={lastRun.status === 'running' ? 'text-amber-300' : 'text-slate-400'}>{lastRun.status === 'running' ? '● Running now' : `Last run (${lastRun.status})`}</span>
          <span className="text-slate-500">{new Date(`${lastRun.startedAt.replace(' ', 'T')}Z`).toLocaleString()}</span>
          <span className="min-w-0 flex-1 truncate" title={lastRun.question}>
            “{lastRun.question.replace(/!\[[^\]]*\]\(hm-file:[^)]*\)/g, '🖼').slice(0, 140)}”
          </span>
          {lastRun.status === 'running' ? (
            <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => watchRun({ runId: lastRun.id, title: doc.name, n: Date.now() })}>
              Follow live
            </button>
          ) : (
            <button className="btn-ghost px-2 py-0.5 text-xs" onClick={() => void enterReplay(lastRun.id)}>
              Show result
            </button>
          )}
          <button className="text-slate-500 hover:text-white" onClick={() => setLastRun(undefined)} aria-label="Hide">
            ✕
          </button>
        </div>
      )}

      {!replaying &&
        run.paused.map((p) => (
          <div key={p.nodeId} className="max-h-[50vh] overflow-auto border-b border-[#30363d] bg-[#11161d] p-2">
            <PausePanel runId={run.runId} pause={p} />
          </div>
        ))}

      {run.connLost && run.running && (
        <div role="alert" className="bg-amber-900/60 px-3 py-1 text-center text-xs text-amber-100">
          Lost the live connection to this run. Reconnecting… the run keeps going on the server.
        </div>
      )}

      <Clock.Provider value={replaying ? replay.now : Date.now}>
      <div className="flex min-h-0 flex-1">
        {!phone && <WorkflowSidebar canvases={mine} onOpen={openCanvas} onRefresh={refreshCanvases} appName={appName} currentId={doc.id} />}
        {!phone && !blocksOpen && (
          <EdgeTab side="left" label="Blocks" title="Show the blocks" onClick={() => setBlocksOpen(true)} />
        )}
        <aside
          className={`${
            phone
              ? `fixed inset-x-0 bottom-14 z-40 max-h-[70dvh] rounded-t-xl border-t shadow-2xl ${sheet === 'palette' ? '' : 'hidden'}`
              : `w-52 shrink-0 border-r ${blocksOpen ? '' : 'hidden'}`
          } space-y-4 overflow-y-auto border-[#30363d] bg-[#11161d] p-3 ${replaying ? 'pointer-events-none opacity-40' : ''}`}
        >
          <div className="flex items-center text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
            {phone ? 'Tap to add a block' : 'Drag onto the workflow'}
            {!phone && (
              <button
                className="btn-ghost pointer-events-auto ml-auto px-2 py-0.5 text-xs normal-case"
                onClick={() => setBlocksOpen(false)}
                title="Hide the blocks"
              >
                ◂
              </button>
            )}
            {phone && (
              <button className="btn-ghost ml-auto px-3 py-2 text-sm normal-case" onClick={() => setSheet(null)}>
                Close
              </button>
            )}
          </div>
          {PALETTE.map((g) => (
          <div key={g.group} className="space-y-1.5">
            <div className="text-xs font-semibold text-slate-500">{g.group}</div>
            {g.types.map((kind) => {
              const m = NODE_META[kind];
              return (
                <button
                  key={kind}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/hivemind', kind);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onClick={() => {
                    addNode(kind);
                    if (phone) setSheet(null);
                  }}
                  title={m.description}
                  className="flex w-full cursor-grab items-center gap-2 rounded-lg border border-[#30363d] bg-[#161b22] px-2.5 py-2 text-left text-sm hover:border-slate-500 active:cursor-grabbing"
                >
                  <span className="h-2.5 w-2.5 rounded-sm" style={{ background: m.color }} />
                  {m.title}
                </button>
              );
            })}
          </div>
          ))}
          {COMING_SOON.map((g) => (
            <div key={g.group} className="space-y-1">
              <div className="text-xs font-semibold text-slate-500">
                {g.group} <span className="font-normal">· coming soon</span>
              </div>
              {g.items.map((i) => (
                <div key={i} className="rounded-lg border border-dashed border-[#30363d] px-2.5 py-1.5 text-xs text-slate-600">
                  {i}
                </div>
              ))}
            </div>
          ))}
        </aside>

        <div className="relative min-w-0 flex-1" onDrop={onDrop} onDragOver={(e) => e.preventDefault()}>
          <InputMic.Provider value={onSpoken}>
          <RunViews.Provider value={views}>
            <ReactFlow
              nodes={nodes}
              edges={edges}
              edgeTypes={edgeTypes}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              nodesConnectable={!replaying}
              isValidConnection={isValidConnection}
              onPaneClick={() => setShowTemplates(false)}
              colorMode="dark"
              fitView
              fitViewOptions={{ padding: 0.2 }}
              // P9: a phone may zoom out further, so "fit" really fits every block (0.5 left the first one off-screen).
              {...(phone && { minZoom: 0.2 })}
              deleteKeyCode={replaying ? null : ['Backspace', 'Delete']}
              defaultEdgeOptions={{ type: 'hive' }}
            >
              <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="#30363d" />
              <Controls showInteractive={false} />
              {!phone && <MiniMap pannable zoomable nodeColor={(n) => NODE_META[(n as HiveFlowNode).data.kind]?.color ?? '#444'} maskColor="rgba(13,17,23,0.7)" />}
            </ReactFlow>
          </RunViews.Provider>
          </InputMic.Provider>
          {replaying && <ReplayBar replay={replay} />}
          {phone && (
            <div className="absolute right-2 bottom-2 z-10 flex gap-2">
              {!replaying && (
                <button className="btn min-h-11 px-4 shadow-lg" onClick={() => setSheet('palette')}>
                  ＋ Block
                </button>
              )}
              <button className="btn min-h-11 px-4 shadow-lg" onClick={() => setSheet('panel')}>
                {selected ? 'Block settings' : 'Inspector'}
              </button>
            </div>
          )}
        </div>

        {!phone && !sideOpen && (
          <EdgeTab
            side="right"
            label={panel === 'builder' ? '✨ Builder' : selected ? 'Block settings' : 'Inspector'}
            title="Show the Inspector and Builder"
            onClick={() => setSideOpen(true)}
          />
        )}
        <aside
          className={`flex flex-col border-[#30363d] bg-[#11161d] ${
            phone
              ? `fixed inset-x-0 bottom-14 z-40 h-[70dvh] rounded-t-xl border-t shadow-2xl ${sheet === 'panel' ? '' : 'hidden'}`
              : `w-96 shrink-0 border-l ${sideOpen ? '' : 'hidden'}`
          }`}
        >
          <div className="flex shrink-0 border-b border-[#30363d] text-sm">
            {!phone && (
              <button className="px-3 py-2 text-slate-400 hover:text-slate-200" onClick={() => setSideOpen(false)} title="Hide this panel">
                ▸
              </button>
            )}
            {(['inspector', 'builder'] as const).map((t) => (
              <button
                key={t}
                className={`flex-1 px-3 py-2 ${panel === t ? 'border-b-2 border-indigo-500 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                onClick={() => setPanel(t)}
              >
                {t === 'inspector' ? 'Inspector' : '✨ Builder'}
              </button>
            ))}
            {phone && (
              <button className="px-4 py-2 text-slate-400" onClick={() => setSheet(null)} aria-label="Close">
                ✕
              </button>
            )}
          </div>
          <div className={`min-h-0 flex-1 overflow-y-auto ${panel === 'builder' ? 'hidden' : ''}`}>
          <Inspector
            node={selected}
            view={selected ? views[selected.id] : undefined}
            models={models}
            providers={providers}
            onChange={(patch) => selected && !replaying && updateNode(selected.id, patch)}
            onDelete={() => selected && !replaying && flow.deleteElements({ nodes: [{ id: selected.id }] })}
            final={shownFinal}
            errors={shownErrors}
            running={run.running || (replaying && replay.playing)}
            runId={replaying ? replay.run!.id : run.final ? run.runId : undefined}
          />
          </div>
          <div className={`min-h-0 flex-1 ${panel === 'builder' ? '' : 'hidden'}`}>
            <BuilderPanel
              graph={graph}
              models={models}
              providers={providers}
              disabled={replaying}
              onApply={(g) => {
                undoStack.current.push({ nodes: nodes.map((n) => ({ ...n, selected: false })), edges });
                show(g);
              }}
              onUndo={
                undoStack.current.length
                  ? () => {
                      const prev = undoStack.current.pop();
                      if (prev) {
                        setNodes(prev.nodes);
                        setEdges(prev.edges);
                        setTimeout(() => flow.fitView({ padding: 0.2, duration: 300 }), 50);
                      }
                    }
                  : undefined
              }
            />
          </div>
        </aside>
      </div>
      </Clock.Provider>
    </div>
  );
}

/** A folded side panel: a thin edge with an arrow and its name written downwards; click to open it again. */
function EdgeTab({ side, label, title, onClick }: { side: 'left' | 'right'; label: string; title: string; onClick: () => void }) {
  return (
    <button
      className={`flex w-8 shrink-0 flex-col items-center gap-2 border-[#30363d] bg-[#11161d] pt-3 text-xs text-slate-400 hover:bg-[#161b22] hover:text-slate-200 ${
        side === 'left' ? 'border-r' : 'border-l'
      }`}
      onClick={onClick}
      title={title}
    >
      <span>{side === 'left' ? '▸' : '◂'}</span>
      <span className="[writing-mode:vertical-rl]">{label}</span>
    </button>
  );
}
