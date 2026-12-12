// The HiveMind map in 3D. Rotate with the left mouse button, move with the right one, zoom with the wheel.
// Opening: "wave drift" — each group floats out of HiveMind together on a soft curve, one wave at a time; every
// bubble sparkles gently as it lands, and the whole map twinkles once when it is open. Bubbles with many
// connections glow and sparkle more. Nothing moves by itself afterwards. Click = that bubble and its connections
// stay lit (panel on the right); click it again = open it. New things wait behind the Update button.
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { forceLink, forceManyBody, forceSimulation } from 'd3-force-3d';
import { useIsPhone } from '../phone';

type Kind = 'core' | 'hub' | 'chat' | 'model' | 'tool' | 'project' | 'file' | 'workflow' | 'skill' | 'picture' | 'decision' | 'helper' | 'memory' | 'agent' | 'conversation' | 'mdfile';
interface MapNode {
  id: string;
  label: string;
  kind: Kind;
  size: number;
  info: string;
  link?: string;
  lock?: 'locked' | 'unlocked';
}
interface MapLink {
  source: string;
  target: string;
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
  { key: 'conversation', label: 'Conversations' },
  { key: 'mdfile', label: 'MD copies' },
  { key: 'model', label: 'Models' },
  { key: 'decision', label: 'Decision (Jev)' },
  { key: 'agent', label: 'Agents' },
  { key: 'helper', label: 'Checkers' },
  { key: 'tool', label: 'Tools' },
  { key: 'memory', label: 'Memory' },
  { key: 'project', label: 'Projects' },
  { key: 'file', label: 'Files' },
  { key: 'workflow', label: 'Workflows' },
  { key: 'skill', label: 'Skills' },
  { key: 'picture', label: 'Pictures' },
];
const KIND_NAME: Partial<Record<Kind, string>> = { core: 'HiveMind', hub: 'group', mdfile: 'MD copy', decision: 'decision model', helper: 'checker' };
const colorOf = (n: MapNode) => (n.kind === 'chat' && n.lock === 'unlocked' ? COLORS.unlocked : COLORS[n.kind]);
const legendKey = (n: MapNode): Kind | 'unlocked' => (n.kind === 'chat' && n.lock === 'unlocked' ? 'unlocked' : n.kind);
const kindName = (n: MapNode) => (n.kind === 'chat' ? `${n.lock ?? 'locked'} chat` : KIND_NAME[n.kind] ?? n.kind);
const MONO = 'ui-monospace, SFMono-Regular, Menlo, monospace';

function open(link?: string) {
  if (!link) return;
  if (link.startsWith('/api/')) window.open(link, '_blank', 'noopener');
  else window.location.assign(link);
}

const ease = (p: number) => 1 - (1 - p) ** 3;
const clamp = (p: number) => (p < 0 ? 0 : p > 1 ? 1 : p);
const Y = new THREE.Vector3(0, 1, 0);
const rnd = () => Math.random() - 0.5;

function texture(kind: 'glow' | 'dot' | 'star') {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const radial = (stops: [number, number][]) => {
    const r = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    for (const [at, a] of stops) r.addColorStop(at, `rgba(255,255,255,${a})`);
    return r;
  };
  if (kind === 'glow') g.fillStyle = radial([[0, 0.85], [0.22, 0.32], [1, 0]]);
  else if (kind === 'dot') g.fillStyle = radial([[0, 1], [0.45, 0.95], [0.6, 0]]);
  else g.fillStyle = radial([[0, 1], [0.08, 0.7], [0.25, 0.08], [1, 0]]);
  g.fillRect(0, 0, 128, 128);
  if (kind === 'star') {
    // A four-pointed sparkle: two thin fading rays across the soft centre.
    g.fillStyle = radial([[0, 0.95], [1, 0]]);
    g.fillRect(0, 62, 128, 4);
    g.fillRect(62, 0, 4, 128);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

interface Body {
  n: MapNode;
  parent: Body | null;
  depth: number;
  tgt: THREE.Vector3;
  cur: THREE.Vector3;
  t0: number;
  dur: number;
  twinkle: number;
  nb: Set<string>;
  deg: number;
  spark: number;
  size: number;
  op: number;
  vis: number;
  show: boolean;
  match: boolean;
  glow: THREE.Sprite;
  dot: THREE.Sprite;
  star: THREE.Sprite;
  label?: HTMLDivElement;
  /** The label width in px, measured once. */
  labelW?: number;
}
interface Edge {
  a: Body;
  b: Body;
  tree: boolean;
  t0: number;
}

/** Everything three.js: the scene, the opening, picking, labels. React only feeds it data, filters and the pick. */
class World {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private composer: EffectComposer;
  private bloom: UnrealBloomPass;
  private lines: THREE.LineSegments | null = null;
  private tex = { glow: texture('glow'), dot: texture('dot'), star: texture('star') };
  private bodies = new Map<string, Body>();
  private order: Body[] = [];
  private edges: Edge[] = [];
  private sparks: THREE.Sprite[] = [];
  private sel: string | null = null;
  private hov: string | null = null;
  private search = '';
  private introEnd = 0;
  private introOpen = false;
  private fit = 300;
  private lineBase = 0.12;
  private glowBase = 0.25;
  private userMoved = false;
  private dolly: { t0: number; t1: number } | null = null;
  private fly: { t: number; tf: THREE.Vector3; tt: THREE.Vector3; cf: THREE.Vector3; ct: THREE.Vector3 } | null = null;
  private raf = 0;
  private ro: ResizeObserver;
  private v = new THREE.Vector3();
  private v2 = new THREE.Vector3();

  constructor(
    private el: HTMLDivElement,
    private labels: HTMLDivElement,
    private onPick: (n: MapNode | null, again: boolean) => void,
    private onIntroDone: () => void,
  ) {
    const w = el.clientWidth || 800;
    const h = el.clientHeight || 600;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setSize(w, h);
    el.appendChild(this.renderer.domElement);
    this.scene.fog = new THREE.FogExp2(0x04060c, 0.0012);
    this.camera = new THREE.PerspectiveCamera(55, w / h, 0.5, 8000);
    this.camera.position.set(0, 26, 70);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.55;
    this.controls.addEventListener('start', () => {
      this.userMoved = true;
      this.fly = null;
    });
    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // Soft bloom on the bright centres only (a strong one turns a busy map into one white cloud).
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.45, 0.4, 0.3);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    // Far stars, for depth.
    const n = 1400;
    const p = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      this.v.set(rnd(), rnd(), rnd()).normalize().multiplyScalar(1400 + Math.random() * 1400);
      p.set([this.v.x, this.v.y, this.v.z], i * 3);
    }
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(p, 3));
    this.scene.add(new THREE.Points(sg, new THREE.PointsMaterial({ color: 0x5c76a3, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.7, fog: false })));
    for (let i = 0; i < 120; i++) {
      const s = this.sprite(this.tex.dot, new THREE.Color('#ffffff'));
      this.sparks.push(s);
    }
    const canvas = this.renderer.domElement;
    let down: { x: number; y: number } | null = null;
    canvas.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }));
    canvas.addEventListener('pointerup', (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
      const b = this.pick(e.clientX, e.clientY);
      this.onPick(b?.n ?? null, !!b && b.n.id === this.sel);
    });
    canvas.addEventListener('pointermove', (e) => {
      const b = this.pick(e.clientX, e.clientY);
      this.hov = b?.n.id ?? null;
      canvas.style.cursor = b ? 'pointer' : 'grab';
    });
    canvas.addEventListener('pointerleave', () => (this.hov = null));
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(el);
    this.raf = requestAnimationFrame(this.frame);
  }

  private sprite(map: THREE.Texture, color: THREE.Color) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map, color, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.scene.add(s);
    return s;
  }

  private resize() {
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.bloom.resolution.set(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private makeBody(n: MapNode): Body {
    const col = new THREE.Color(colorOf(n));
    return {
      n,
      parent: null,
      depth: 0,
      tgt: new THREE.Vector3(),
      cur: new THREE.Vector3(),
      t0: 0,
      dur: 1,
      twinkle: -1e9,
      nb: new Set(),
      deg: 0,
      spark: 0.5,
      size: 1.2 + Math.sqrt(Math.max(1, n.size)) * 0.95,
      op: 0,
      vis: 1,
      show: true,
      match: true,
      glow: this.sprite(this.tex.glow, col),
      dot: this.sprite(this.tex.dot, col.clone().lerp(new THREE.Color('#ffffff'), 0.35)),
      star: this.sprite(this.tex.star, col.clone().lerp(new THREE.Color('#ffffff'), 0.6)),
    };
  }

  private dropBody(b: Body) {
    for (const s of [b.glow, b.dot, b.star]) {
      this.scene.remove(s);
      s.material.dispose();
    }
    b.label?.remove();
  }

  /** New data. First time (or a new map): the opening. Update: only the new bubbles drift in, the rest stays put. */
  setData(d: HiveMapData, update: boolean) {
    const now = performance.now() / 1000;
    const next = new Map<string, Body>();
    const fresh = new Set<Body>();
    for (const n of d.nodes) {
      const old = this.bodies.get(n.id);
      if (old) {
        old.n = n;
        old.nb = new Set();
        next.set(n.id, old);
      } else {
        const b = this.makeBody(n);
        fresh.add(b);
        next.set(n.id, b);
      }
    }
    for (const [id, b] of this.bodies) if (!next.has(id)) this.dropBody(b);
    if (!update) for (const b of next.values()) fresh.add(b);
    const edges: Edge[] = [];
    for (const l of d.links) {
      const a = next.get(l.source);
      const b = next.get(l.target);
      if (!a || !b || a === b) continue;
      a.nb.add(b.n.id);
      b.nb.add(a.n.id);
      edges.push({ a, b, tree: false, t0: 0 });
    }
    // Out of HiveMind, breadth first: who each bubble hangs on, and its wave.
    const core = [...next.values()].find((b) => b.n.kind === 'core') ?? next.values().next().value;
    const order: Body[] = [];
    if (core) {
      const adj = new Map<Body, Body[]>();
      for (const e of edges) {
        (adj.get(e.a) ?? adj.set(e.a, []).get(e.a)!).push(e.b);
        (adj.get(e.b) ?? adj.set(e.b, []).get(e.b)!).push(e.a);
      }
      const seen = new Set<Body>([core]);
      core.parent = null;
      core.depth = 0;
      order.push(core);
      for (let i = 0; i < order.length; i++)
        for (const k of adj.get(order[i]) ?? [])
          if (!seen.has(k)) {
            seen.add(k);
            if (fresh.has(k)) {
              k.parent = order[i];
              k.depth = order[i].depth + 1;
            }
            order.push(k);
          }
      for (const b of next.values())
        if (!seen.has(b)) {
          b.parent = core;
          b.depth = 1;
          order.push(b);
        }
    }
    for (const e of edges) {
      if (e.a.parent === e.b) [e.a, e.b] = [e.b, e.a];
      e.tree = e.b.parent === e.a;
    }
    for (const b of next.values()) {
      b.deg = b.nb.size;
      b.spark = 0.45 + Math.min(1.3, Math.log2(1 + b.deg) / 3);
    }
    this.bodies = next;
    this.order = order;
    this.edges = edges;
    if (fresh.size) this.layout(fresh, update);
    this.fit = Math.max(120, ...order.map((b) => b.tgt.length())) * 2.1 + 40;
    // Timings: wave drift — a whole group together, one wave after another.
    if (!update) {
      for (const b of order) {
        b.t0 = now + (0.8 + b.depth * 2.4) * 0.85;
        b.dur = 3.4 * 0.85 * 1.25;
      }
      this.introEnd = Math.max(now, ...order.map((b) => b.t0 + b.dur));
      // One small blink of everything when it is all open: that is how you see it is finished.
      for (const b of order) b.twinkle = this.introEnd + 0.3 + Math.random() * 0.5;
      for (const e of edges) e.t0 = e.tree ? 0 : this.introEnd + 0.2;
      this.introOpen = true;
      this.userMoved = false;
      this.fly = null;
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(0, 26, 70);
      this.dolly = { t0: now, t1: now + (this.introEnd - now) * 0.75 };
    } else {
      const minDepth = Math.min(...[...fresh].map((b) => b.depth));
      for (const b of fresh) {
        b.t0 = now + 0.4 + (b.depth - minDepth) * 1.0;
        b.dur = 2.9;
      }
      // The new ones blink once together when the last of them has landed.
      const done = Math.max(...[...fresh].map((b) => b.t0 + b.dur));
      for (const b of fresh) b.twinkle = done + 0.3 + Math.random() * 0.4;
      for (const e of edges) e.t0 = e.tree ? 0 : Math.max(e.a.t0 + e.a.dur, e.b.t0 + e.b.dur) + 0.2;
    }
    // One set of line segments for every connection.
    if (this.lines) {
      this.scene.remove(this.lines);
      this.lines.geometry.dispose();
      (this.lines.material as THREE.Material).dispose();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(edges.length * 6), 3));
    // Colour with its own see-through value per end (normal blending: many lines don't add up to white).
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(edges.length * 8), 4));
    this.lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
    // The lines move every frame, so their bounds are never right: without this, three.js skips drawing them as soon
    // as the camera looks away from the middle (the picked bubble's lines vanished, only the flowing lights stayed).
    this.lines.frustumCulled = false;
    // The busier the map, the fainter each line, so it stays readable.
    this.lineBase = Math.max(0.05, Math.min(0.16, 3 / Math.sqrt(Math.max(1, edges.length))));
    this.glowBase = Math.max(0.1, Math.min(0.3, 4 / Math.sqrt(Math.max(1, order.length))));
    this.scene.add(this.lines);
  }

  /** A calm 3D layout, worked out once (new bubbles around the ones already placed, which stay where they are). */
  private layout(fresh: Set<Body>, keepOld: boolean) {
    for (const b of this.order)
      if (fresh.has(b)) {
        const p = b.parent?.tgt;
        if (b.n.kind === 'core' && !keepOld) b.tgt.set(0, 0, 0);
        else b.tgt.set((p?.x ?? 0) + rnd() * 30, (p?.y ?? 0) + rnd() * 30, (p?.z ?? 0) + rnd() * 30);
      }
    const sim = this.order.map((b) => {
      const fixed = b.n.kind === 'core' || (keepOld && !fresh.has(b));
      return { id: b.n.id, x: b.tgt.x, y: b.tgt.y, z: b.tgt.z, ...(fixed && { fx: b.tgt.x, fy: b.tgt.y, fz: b.tgt.z }) };
    });
    const links = this.edges.map((e) => ({ source: e.a.n.id, target: e.b.n.id, tree: e.tree, from: e.a.n.kind }));
    type L = { tree: boolean; from: Kind };
    const s = forceSimulation(sim, 3)
      .force('link', forceLink(links).id((d: { id: string }) => d.id).distance((l: L) => (l.from === 'core' ? 62 : l.tree ? (l.from === 'hub' ? 34 : 20) : 46)).strength((l: L) => (l.tree ? 0.8 : 0.04)))
      .force('charge', forceManyBody().strength(-40).distanceMax(320))
      .stop();
    for (let i = 0; i < (keepOld ? 120 : 300); i++) s.tick();
    sim.forEach((p, i) => this.order[i].tgt.set(p.x, p.y, p.z));
  }

  setFilter(show: (n: MapNode) => boolean, search: string) {
    this.search = search;
    for (const b of this.bodies.values()) {
      b.show = show(b.n);
      b.match = !search || b.n.label.toLowerCase().includes(search);
    }
  }

  select(id: string | null) {
    this.sel = id;
    const b = id ? this.bodies.get(id) : undefined;
    if (!b) return;
    const dir = this.camera.position.clone().sub(this.controls.target).setLength(Math.max(70, b.size * 16));
    this.fly = { t: performance.now() / 1000, tf: this.controls.target.clone(), tt: b.tgt.clone(), cf: this.camera.position.clone(), ct: b.tgt.clone().add(dir) };
  }

  skip() {
    const now = performance.now() / 1000;
    for (const b of this.order)
      if (b.t0 + b.dur > now) {
        b.t0 = now - b.dur - 1;
        b.twinkle = now + 0.2 + Math.random() * 1.2;
      }
    for (const e of this.edges) if (!e.tree && e.t0 > now) e.t0 = now;
    this.introEnd = now;
    if (!this.userMoved) this.dolly = { t0: now - 1, t1: now };
  }

  private pick(cx: number, cy: number): Body | null {
    const r0 = this.renderer.domElement.getBoundingClientRect();
    const f = r0.height / 2 / Math.tan((27.5 * Math.PI) / 180);
    let best: Body | null = null;
    let bd = 1e9;
    for (const b of this.order) {
      if (b.op < 0.3 || b.vis < 0.3) continue;
      this.v.copy(b.cur).project(this.camera);
      if (this.v.z > 1) continue;
      const x = r0.left + ((this.v.x + 1) / 2) * r0.width;
      const y = r0.top + ((1 - this.v.y) / 2) * r0.height;
      const r = Math.max(10, (b.size * 1.6 * f) / this.camera.position.distanceTo(b.cur));
      const d = Math.hypot(x - cx, y - cy);
      if (d < r && d < bd) {
        bd = d;
        best = b;
      }
    }
    return best;
  }

  private frame = () => {
    this.raf = requestAnimationFrame(this.frame);
    const t = performance.now() / 1000;
    const s = this.sel ? this.bodies.get(this.sel) : undefined;
    const h = !s && this.hov ? this.bodies.get(this.hov) : undefined;
    for (const b of this.order) {
      const p = clamp((t - b.t0) / b.dur);
      const e = ease(p);
      const par = b.parent;
      if (!par || p >= 1) b.cur.copy(b.tgt);
      else {
        // The soft curve: out past the side of the straight line, then onto its place (all bend the same way).
        const off = this.v.copy(b.tgt).sub(par.tgt);
        const side = this.v2.copy(off).cross(Y);
        if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
        side.setLength(off.length() * 0.3 * Math.sin(e * Math.PI));
        b.cur.lerpVectors(par.cur, b.tgt, e).add(side);
      }
      b.op = e;
      b.vis += ((b.show ? 1 : 0) - b.vis) * 0.12;
      // The sparkle: one small blink when the whole map is open — a little bigger with more connections.
      const flash = Math.exp(-(((t - b.twinkle) * 5) ** 2)) * 0.45 * b.spark;
      const d = s ? (b === s ? 1.3 : s.nb.has(b.n.id) ? 1 : 0.08) : h ? (b === h || h.nb.has(b.n.id) ? 1 : 0.3) : 1;
      const dm = d * (this.search && !b.match ? 0.15 : 1) * b.vis;
      const sc = (0.3 + 0.7 * e) * (b === s ? 1 + 0.12 * Math.sin(t * 3.3) : 1);
      const halo = 1 + Math.min(0.7, Math.log2(1 + b.deg) * 0.1);
      b.glow.position.copy(b.cur);
      b.glow.scale.setScalar(b.size * 3.2 * sc * halo * (1 + flash * 0.3));
      b.glow.material.opacity = Math.min(1, (this.glowBase * halo * b.op + flash * 0.15) * dm);
      b.dot.position.copy(b.cur);
      b.dot.scale.setScalar(b.size * 1.2 * sc);
      b.dot.material.opacity = Math.min(1, b.op * dm);
      b.star.position.copy(b.cur);
      b.star.scale.setScalar(b.size * (2.5 + 1.5 * b.spark) * (0.7 + 0.5 * flash));
      b.star.material.opacity = Math.min(1, flash * 0.7 * dm);
      b.star.material.rotation = t * 0.4 + b.depth;
    }
    if (this.lines) {
      const pos = this.lines.geometry.attributes.position as THREE.BufferAttribute;
      const col = this.lines.geometry.attributes.color as THREE.BufferAttribute;
      const pa = pos.array as Float32Array;
      const ca = col.array as Float32Array;
      this.edges.forEach((ed, i) => {
        const op = (ed.tree ? ed.b.op ** 2.5 : ease(clamp((t - ed.t0) / 2.4))) * Math.min(ed.a.vis, ed.b.vis);
        const touch = s ? ed.a === s || ed.b === s : h ? ed.a === h || ed.b === h : false;
        const base = this.lineBase;
        const on = s ? (touch ? 1 : base * 0.25) : h ? (touch ? 0.6 : base * 0.5) : base;
        const k = op * on * (this.search && !(ed.a.match && ed.b.match) ? 0.3 : 1);
        const a = ed.a.cur;
        const b = ed.b.cur;
        pa.set([a.x, a.y, a.z, b.x, b.y, b.z], i * 6);
        const ca1 = ed.a.glow.material.color;
        const cb = ed.b.glow.material.color;
        // The picked bubble's lines: a little whiter, so the light can be seen running over them.
        const w = s && touch ? 0.3 : 0;
        const mix = (c: number) => c + (1 - c) * w;
        ca.set([mix(ca1.r), mix(ca1.g), mix(ca1.b), k, mix(cb.r), mix(cb.g), mix(cb.b), k], i * 8);
      });
      pos.needsUpdate = true;
      col.needsUpdate = true;
    }
    // Light flowing out of the picked bubble to everything it connects to.
    let u = 0;
    if (s)
      for (const ed of this.edges) {
        if (ed.a !== s && ed.b !== s) continue;
        const o = ed.a === s ? ed.b : ed.a;
        for (let k = 0; k < 3 && u < this.sparks.length; k++, u++) {
          const tt = (t / 2.4 + k / 3 + o.depth * 0.13) % 1;
          const sp = this.sparks[u];
          sp.position.lerpVectors(s.cur, o.cur, tt);
          sp.scale.setScalar(1.3);
          sp.material.color.copy(o.glow.material.color);
          sp.material.opacity = Math.sin(tt * Math.PI) * o.op * o.vis;
        }
      }
    for (; u < this.sparks.length; u++) this.sparks[u].material.opacity = 0;
    // Camera: slowly back out during the opening (unless you take over), glide to a picked bubble.
    if (this.dolly && !this.userMoved && !this.fly) {
      const p = ease(clamp((t - this.dolly.t0) / Math.max(0.01, this.dolly.t1 - this.dolly.t0)));
      this.camera.position.sub(this.controls.target).setLength(70 + (this.fit - 70) * p).add(this.controls.target);
      if (p >= 1) this.dolly = null;
    }
    if (this.fly) {
      const p = ease(clamp((t - this.fly.t) / 1.5));
      this.controls.target.lerpVectors(this.fly.tf, this.fly.tt, p);
      this.camera.position.lerpVectors(this.fly.cf, this.fly.ct, p);
      if (p >= 1) this.fly = null;
    }
    if (this.introOpen && t > this.introEnd) {
      this.introOpen = false;
      this.onIntroDone();
    }
    this.controls.update();
    this.composer.render();
    this.drawLabels(s);
  };

  /** Names: HiveMind and the groups always; the picked one, its connections and the hovered one too. */
  private drawLabels(s: Body | undefined) {
    const w = this.el.clientWidth;
    const h = this.el.clientHeight;
    // P11: labels that would sit on top of each other: the more important one stays (picked, hovered, HiveMind and the
    // groups, then the rest), the other is hidden for this frame ("LOCKED CHATS" ran over "MODELS").
    const placed: { x: number; y: number; w: number; h: number }[] = [];
    const rank = (b: Body) => (b === s ? 4 : b.n.id === this.hov ? 3 : b.n.kind === 'core' ? 2 : b.n.kind === 'hub' ? 1 : 0);
    const shown: { b: Body; x: number; y: number }[] = [];
    for (const b of this.order) {
      const big = b.n.kind === 'core' || b.n.kind === 'hub';
      const show = b.op > 0.5 && b.vis > 0.5 && (big || b === s || (!!s && s.nb.has(b.n.id)) || b.n.id === this.hov || (!!this.search && b.match));
      if (!show) {
        if (b.label) b.label.style.display = 'none';
        continue;
      }
      if (!b.label) {
        const el = document.createElement('div');
        el.textContent = b.n.label.length > 40 ? `${b.n.label.slice(0, 38)}…` : b.n.label;
        Object.assign(el.style, { position: 'absolute', transform: 'translate(-50%, 10px)', whiteSpace: 'nowrap', fontFamily: MONO, fontSize: big ? '12px' : '11px', fontWeight: big ? '600' : '400', color: big ? colorOf(b.n) : '#cbd5e1', textShadow: '0 0 6px #000, 0 0 3px #000', letterSpacing: big ? '0.06em' : '0' });
        if (big) el.textContent = el.textContent.toUpperCase();
        this.labels.appendChild(el);
        b.label = el;
      }
      this.v.copy(b.cur).project(this.camera);
      if (this.v.z > 1) {
        b.label.style.display = 'none';
        continue;
      }
      shown.push({ b, x: ((this.v.x + 1) / 2) * w, y: ((1 - this.v.y) / 2) * h });
    }
    shown.sort((p, q) => rank(q.b) - rank(p.b));
    for (const { b, x, y } of shown) {
      const el = b.label!;
      if (el.style.display === 'none') el.style.display = '';
      // Measured once (the text never changes); the label sits centred under the bubble (translate -50%, +10px).
      const lw = (b.labelW ||= el.offsetWidth || 60);
      const r = { x: x - lw / 2 - 3, y: y + 7, w: lw + 6, h: 19 };
      if (placed.some((p) => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h)) {
        el.style.display = 'none';
        continue;
      }
      placed.push(r);
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      el.style.opacity = String(Math.min(1, b.op));
    }
  }

  dispose() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.controls.dispose();
    for (const b of this.bodies.values()) this.dropBody(b);
    Object.values(this.tex).forEach((t) => t.dispose());
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.labels.innerHTML = '';
  }
}

export function MapView({ chatId, onClose }: { chatId?: string; onClose?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const labelBox = useRef<HTMLDivElement>(null);
  const world = useRef<World | null>(null);
  const dataRef = useRef<HiveMapData | null>(null);
  const [data, setData] = useState<HiveMapData | null>(null);
  const [pending, setPending] = useState<HiveMapData | null>(null);
  const [error, setError] = useState('');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [lockView, setLockView] = useState<'all' | 'locked' | 'unlocked'>('all');
  const [search, setSearch] = useState('');
  // P10: on a phone the tree starts closed (it covered most of the map) and opens as a bottom sheet.
  const phone = useIsPhone();
  const phoneRef = useRef(phone);
  phoneRef.current = phone;
  const [treeOpen, setTreeOpen] = useState(() => !(typeof window !== 'undefined' && window.matchMedia?.('(max-width: 767px)').matches));
  const [selected, setSelected] = useState<MapNode | null>(null);
  const [intro, setIntro] = useState(false);

  // The 3D world, made once.
  useEffect(() => {
    if (!box.current || !labelBox.current) return;
    let w: World;
    try {
      w = new World(
        box.current,
        labelBox.current,
        (n, again) => {
          if (n && again) open(n.link);
          else setSelected(n ? (dataRef.current?.nodes.find((x) => x.id === n.id) ?? n) : null);
          // P11: a tap on the map closes the tree sheet on a phone (it stayed on top of the map).
          if (phoneRef.current) setTreeOpen(false);
        },
        () => setIntro(false),
      );
    } catch {
      setError('this browser cannot draw 3D (WebGL is off)');
      return;
    }
    world.current = w;
    return () => {
      w.dispose();
      world.current = null;
    };
  }, []);

  // Load; check every 20 s for new things (they wait behind the Update button).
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
            world.current?.setData(d, false);
            setIntro(true);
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
    };
  }, [chatId]);

  useEffect(() => {
    world.current?.setFilter((n) => !hidden.has(legendKey(n)) && (lockView === 'all' || !n.lock || n.lock === lockView || n.kind === 'core'), search.trim().toLowerCase());
  }, [hidden, lockView, search, data]);

  useEffect(() => world.current?.select(selected?.id ?? null), [selected]);

  const neighbours = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const l of data?.links ?? []) {
      (m.get(l.source) ?? m.set(l.source, new Set()).get(l.source)!).add(l.target);
      (m.get(l.target) ?? m.set(l.target, new Set()).get(l.target)!).add(l.source);
    }
    return m;
  }, [data]);

  const applyUpdate = () => {
    if (!pending) return;
    dataRef.current = pending;
    world.current?.setData(pending, true);
    setData(pending);
    setPending(null);
  };

  const centerOn = (id?: string, link?: string) => {
    const n = id ? data?.nodes.find((x) => x.id === id) : undefined;
    if (n) setSelected(n);
    else if (link) open(link);
    // P11: picking an item closes the tree sheet on a phone, so the map shows it.
    if (n && phone) setTreeOpen(false);
  };

  const newCount = pending ? pending.nodes.length - (data?.nodes.length ?? 0) : 0;

  return (
    <div className="relative h-full w-full overflow-hidden text-slate-200" style={{ background: 'radial-gradient(ellipse at 50% 45%, #0f1a33 0%, #070b16 55%, #04060c 100%)' }}>
      <div ref={box} className="absolute inset-0" />
      <div ref={labelBox} className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" />
      <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex flex-wrap items-center gap-3 px-4 py-3" style={{ fontFamily: MONO }}>
        <span className={`font-semibold text-sky-300 ${phone ? "text-xs tracking-wider" : "text-sm tracking-[0.2em]"}`}>◆ {(data?.title ?? (chatId ? 'CHAT' : 'HIVEMIND')).toUpperCase().slice(0, 40)} · MAP</span>
        {data?.unlocked && (
          <div className="pointer-events-auto flex overflow-hidden rounded-md border border-sky-900/70 text-xs">
            {(['all', 'locked', 'unlocked'] as const).map((v) => (
              <button key={v} onClick={() => setLockView(v)} className={`px-2.5 py-1 uppercase tracking-wider ${lockView === v ? 'bg-sky-500/20 text-sky-200' : 'text-slate-400 hover:text-slate-200'}`}>
                {v}
              </button>
            ))}
          </div>
        )}
        {phone && (
          // P10: the TREE button sits next to the search box, never on it.
          <button onClick={() => setTreeOpen((v) => !v)} className={`pointer-events-auto rounded-md border px-2.5 py-1 text-xs uppercase tracking-widest ${treeOpen ? 'border-sky-500 bg-sky-500/20 text-sky-200' : 'border-sky-900/70 text-sky-300'}`} aria-expanded={treeOpen}>
            {treeOpen ? '▾' : '▸'} Tree
          </button>
        )}
        <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search the map…" className="pointer-events-auto min-w-0 flex-1 rounded-md sm:w-44 sm:flex-none border border-sky-900/70 bg-black/30 px-2 py-1 text-xs text-slate-200 placeholder-slate-500 outline-none focus:border-sky-500" />
        {pending && (
          <button onClick={applyUpdate} className="pointer-events-auto animate-pulse rounded-md border border-emerald-400/70 bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-emerald-200 shadow-[0_0_14px_rgba(52,211,153,0.5)]" title="Add what is new since the map opened">
            ⟳ Update · {newCount > 0 ? `${newCount} new` : 'new'}
          </button>
        )}
        <div className={`ml-auto flex-wrap gap-3 text-[11px] text-slate-400 ${phone ? 'hidden' : 'flex'}`}>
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
      {/* P11: on a phone the legend is one row that scrolls sideways, and it hides while the tree sheet is open. */}
      <div className={`absolute z-10 gap-1.5 text-[11px] ${phone ? `inset-x-2 bottom-2 flex-nowrap overflow-x-auto pb-1 ${treeOpen ? 'hidden' : 'flex'}` : 'bottom-3 left-3 flex max-w-[70%] flex-wrap'}`}>
        {LEGEND.filter((l) => data?.nodes.some((n) => legendKey(n) === l.key)).map((l) => (
          <button
            key={l.key}
            onClick={() => setHidden((h) => (h.has(l.key) ? new Set([...h].filter((x) => x !== l.key)) : new Set([...h, l.key])))}
            className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/10 bg-black/40 px-2 py-0.5 ${hidden.has(l.key) ? 'opacity-35' : ''}`}
            title={hidden.has(l.key) ? 'Show' : 'Hide'}
          >
            <span className="h-2 w-2 rounded-full" style={{ background: COLORS[l.key], boxShadow: `0 0 6px ${COLORS[l.key]}` }} />
            {l.label}
          </button>
        ))}
      </div>
      <div className={`pointer-events-none absolute bottom-3 right-3 z-10 text-[10px] uppercase tracking-widest text-slate-500 ${phone ? 'hidden' : ''}`} style={{ fontFamily: MONO }}>
        left-drag = rotate · right-drag = move · scroll = zoom · click = connections · click again = open
      </div>
      {phone ? (
        treeOpen && (
          <div className="absolute inset-x-0 bottom-0 z-20 flex max-h-[55%] flex-col rounded-t-xl border border-sky-900/50 bg-[#060a14]/95 backdrop-blur" data-testid="map-tree-sheet">
            <div className="flex items-center px-3 py-1 text-[11px] uppercase tracking-widest text-sky-300">
              Tree
              <button onClick={() => setTreeOpen(false)} className="ml-auto px-3 text-slate-400" aria-label="Close the tree">
                ✕
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto px-1 pb-2 text-sm" style={{ fontFamily: MONO }}>
              {data?.tree.map((t) => <TreeRow key={t.label} item={t} depth={0} onPick={centerOn} />)}
            </div>
          </div>
        )
      ) : (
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
      )}
      {intro && data && (
        <button onClick={() => world.current?.skip()} className={`absolute right-3 z-20 rounded-md ${phone ? 'top-14' : 'bottom-12'} border border-sky-700 bg-black/50 px-3 py-1 text-xs uppercase tracking-widest text-sky-200 hover:border-sky-400`} style={{ fontFamily: MONO }}>
          Skip ⏭
        </button>
      )}
      {selected && <ConnectionsPanel phone={phone} node={selected} nodes={data?.nodes ?? []} neighbours={[...(neighbours.get(selected.id) ?? [])]} onPick={(id) => centerOn(id)} onClose={() => setSelected(null)} />}
      {!data && !error && <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-400">Drawing the map…</div>}
      {error && <div className="absolute inset-0 flex items-center justify-center text-sm text-red-300">Could not load the map: {error}</div>}
    </div>
  );
}

function TreeRow({ item, depth, onPick }: { item: TreeItem; depth: number; onPick: (id?: string, link?: string) => void }) {
  const [isOpen, setOpen] = useState(depth === 0);
  const kids = item.children ?? [];
  return (
    <div>
      <div className="flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-slate-300 hover:bg-sky-500/10 hover:text-sky-200" style={{ paddingLeft: 4 + depth * 12 }}>
        <span className="w-3 shrink-0 text-slate-500" onClick={() => setOpen((v) => !v)}>
          {kids.length ? (isOpen ? '▾' : '▸') : '·'}
        </span>
        <span className="truncate" title={item.label} onClick={() => (kids.length && !item.nodeId ? setOpen((v) => !v) : onPick(item.nodeId, item.link))}>
          {kids.length ? '📁 ' : ''}
          {item.label}
        </span>
      </div>
      {isOpen && kids.map((k, i) => <TreeRow key={`${k.label}-${i}`} item={k} depth={depth + 1} onPick={onPick} />)}
    </div>
  );
}

/** The picked bubble: what it is, how many connections, each one (click to go there), and Open. */
function ConnectionsPanel({ node, nodes, neighbours, onPick, onClose, phone }: { node: MapNode; nodes: MapNode[]; neighbours: string[]; onPick: (id: string) => void; onClose: () => void; phone?: boolean }) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const groups = new Map<string, MapNode[]>();
  for (const id of neighbours) {
    const n = byId.get(id);
    if (n) (groups.get(kindName(n)) ?? groups.set(kindName(n), []).get(kindName(n))!).push(n);
  }
  const c = colorOf(node);
  return (
    // P11: on a phone a small card at the bottom (a tap on the map closes it), not a panel over half the map.
    <div className={`absolute z-20 flex flex-col rounded-lg border bg-[#060a14]/90 text-xs backdrop-blur ${phone ? 'inset-x-2 bottom-2 max-h-[40%]' : 'bottom-12 right-3 top-14 w-72'}`} style={{ borderColor: `${c}66`, fontFamily: MONO }}>
      <div className="flex items-start gap-2 border-b border-white/5 px-3 py-2">
        <span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: c, boxShadow: `0 0 8px ${c}` }} />
        <div className="min-w-0 flex-1">
          <div className="truncate font-semibold" style={{ color: c }} title={node.label}>
            {node.label}
          </div>
          <div className="text-[10px] uppercase tracking-wider text-slate-500">{kindName(node)}</div>
        </div>
        <button onClick={onClose} className="text-slate-500 hover:text-slate-200" title="Close">
          ✕
        </button>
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
            <div className="px-2 py-1 text-[10px] uppercase tracking-widest text-slate-500">
              {kind} · {list.length}
            </div>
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
